// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::store::portable_sync_feed;

#[path = "handoff_segments_history.rs"]
mod history;
pub(in crate::runtime_work::store::sqlite) use history::first_frozen_message_payload_in_tx;
#[cfg(test)]
pub(in crate::runtime_work::store) use history::prepare_materialized_messages;
pub(in crate::runtime_work) use history::PreparedHistory;
use history::{materialize_messages_in_tx, task_message_count_in_tx};

pub(super) const UNFINISHED_INDEX: &str = "runtime_work_handoff_segments_unfinished";

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_work_message_navigation (
        task_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        preview BLOB NOT NULL,
        PRIMARY KEY(task_id, ordinal),
        FOREIGN KEY(task_id, ordinal) REFERENCES runtime_work_messages(task_id, ordinal)
            ON UPDATE CASCADE ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runtime_work_handoff_segments (
        task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id)
            ON UPDATE CASCADE ON DELETE CASCADE,
        segment_seq INTEGER NOT NULL,
        segment_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        provider_instance_id TEXT,
        provider_revision TEXT,
        model_label TEXT NOT NULL,
        native_session_id TEXT,
        baseline_commit_oid TEXT,
        start_ordinal INTEGER,
        end_ordinal INTEGER,
        frozen_message_count INTEGER NOT NULL DEFAULT 0,
        source_client_message_id TEXT,
        request_fingerprint TEXT,
        first_turn_id TEXT,
        launch_token TEXT,
        execution_state TEXT NOT NULL
            CHECK(execution_state IN ('pending_launch', 'running', 'recovery_required', 'completed', 'failed')),
        handoff_reason TEXT NOT NULL,
        handoff_meta BLOB,
        retry_input BLOB,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        PRIMARY KEY(task_id, segment_seq)
    ) STRICT, WITHOUT ROWID;

    CREATE UNIQUE INDEX IF NOT EXISTS runtime_work_handoff_segments_by_id
        ON runtime_work_handoff_segments(task_id, segment_id);

    CREATE UNIQUE INDEX IF NOT EXISTS runtime_work_handoff_segments_by_client_msg
        ON runtime_work_handoff_segments(task_id, source_client_message_id)
        WHERE source_client_message_id IS NOT NULL;

    -- SQLite 3.46 needs the predicate columns to cover the latest boundary seek.
    DROP INDEX IF EXISTS runtime_work_handoff_boundary;
    CREATE INDEX IF NOT EXISTS runtime_work_handoff_visible_boundary
        ON runtime_work_handoff_segments(task_id, segment_seq DESC, ended_at, end_ordinal)
        WHERE ended_at IS NOT NULL AND end_ordinal IS NOT NULL;

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_turn
        ON runtime_work_handoff_segments(task_id, first_turn_id)
        WHERE first_turn_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_retry
        ON runtime_work_handoff_segments(task_id, CASE WHEN json_valid(CAST(handoff_meta AS TEXT)) THEN json_extract(CAST(handoff_meta AS TEXT), '$.retryClientMessageId') END);

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_frozen_codex
        ON runtime_work_handoff_segments(native_session_id)
        WHERE runtime = 'codex' COLLATE NOCASE AND ended_at IS NOT NULL;

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_codex_by_task
        ON runtime_work_handoff_segments(task_id, segment_seq DESC, native_session_id)
        WHERE runtime = 'codex' COLLATE NOCASE AND ended_at IS NOT NULL AND native_session_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_acp_provider
        ON runtime_work_handoff_segments(task_id, provider_instance_id, provider_revision)
        WHERE runtime = 'acp';

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_segments_unfinished
        ON runtime_work_handoff_segments(execution_state, task_id, segment_seq)
        WHERE execution_state IN ('pending_launch', 'running');
";

#[path = "handoff_segments_types.rs"]
mod types;
pub(crate) use types::{
    HandoffCommitOutcome, HandoffCommitRequest, HandoffExecutionState, HandoffInitialSegmentSeed,
    HandoffSegmentRecord, HandoffTaskMetadataPatch, RecoveredHandoffBatch, SettledHandoff,
    UnfinishedHandoff,
};

pub(super) fn has_lookup_indexes(connection: &Connection) -> io::Result<bool> {
    connection
        .query_row(
            "SELECT count(*) = 5 FROM pragma_index_list('runtime_work_handoff_segments')
             WHERE name IN ('runtime_work_handoff_visible_boundary', 'runtime_work_handoff_retry', 'runtime_work_handoff_frozen_codex',
                            'runtime_work_handoff_codex_by_task', 'runtime_work_handoff_acp_provider')",
            [],
            |row| row.get(0),
        )
        .map_err(io::Error::other)
}

pub(in crate::runtime_work::store) fn has_frozen_message_count_column(
    connection: &Connection,
) -> io::Result<bool> {
    connection
        .prepare("SELECT 1 FROM pragma_table_info('runtime_work_handoff_segments') WHERE name = 'frozen_message_count'")
        .map_err(io::Error::other)?
        .exists([])
        .map_err(io::Error::other)
}

pub(super) fn has_retry_input_column(connection: &Connection) -> io::Result<bool> {
    connection.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('runtime_work_handoff_segments') WHERE name = 'retry_input')",[],|row|row.get(0)).map_err(io::Error::other)
}

// Ordinals can have gaps. Seek the last visible position instead of counting rows.
macro_rules! visible_prefix_size {
    () => {
        "COALESCE((SELECT v.position + 1 FROM runtime_work_visible_messages v
            WHERE v.task_id = b.task_id AND v.ordinal <= b.end_ordinal
            ORDER BY v.ordinal DESC LIMIT 1), 0)"
    };
}

// Select the latest sequence using the partial boundary index before reading
// the row. Preview builds left zero counters unfilled. Any other mismatch is
// invalid (-1), so metadata restoration can isolate the task before loading it.
macro_rules! frozen_boundary_sql {
    ($task:literal, $extra:literal) => {
        concat!(
            "SELECT ",
            $extra,
            " CASE WHEN b.frozen_message_count = 0 THEN ",
            handoff_segments::visible_prefix_size!(),
            " WHEN b.frozen_message_count = ",
            handoff_segments::visible_prefix_size!(),
            " THEN b.frozen_message_count ELSE -1 END
              FROM runtime_work_handoff_segments b
              WHERE b.task_id = ",
            $task,
            " AND b.segment_seq = (
                  SELECT MAX(segment_seq) FROM runtime_work_handoff_segments
                  WHERE task_id = ",
            $task,
            " AND ended_at IS NOT NULL AND end_ordinal IS NOT NULL)"
        )
    };
}
pub(super) use {frozen_boundary_sql, visible_prefix_size};

pub(in crate::runtime_work::store) fn ensure(connection: &Connection) -> io::Result<()> {
    connection.execute_batch(SCHEMA).map_err(io::Error::other)?;
    if !has_retry_input_column(connection)? {
        connection
            .execute(
                "ALTER TABLE runtime_work_handoff_segments ADD COLUMN retry_input BLOB",
                [],
            )
            .map_err(io::Error::other)?;
    }
    if !has_frozen_message_count_column(connection)? {
        connection
            .execute(
                "ALTER TABLE runtime_work_handoff_segments
                 ADD COLUMN frozen_message_count INTEGER NOT NULL DEFAULT 0",
                [],
            )
            .map_err(io::Error::other)?;
        connection
            .execute(
                concat!(
                    "UPDATE runtime_work_handoff_segments AS b SET frozen_message_count=",
                    visible_prefix_size!(),
                    " WHERE b.ended_at IS NOT NULL AND b.end_ordinal IS NOT NULL"
                ),
                [],
            )
            .map_err(io::Error::other)?;
    }
    Ok(())
}

pub(super) fn frozen_end_ordinal_in_tx(
    connection: &Connection,
    task_id: &str,
) -> io::Result<Option<i64>> {
    Ok(frozen_end_and_count_in_tx(connection, task_id)?.map(|(end, _)| end))
}

/// Two indexed lookups for the segment and its visible prefix, with no row count scan.
pub(super) fn frozen_end_and_count_in_tx(
    connection: &Connection,
    task_id: &str,
) -> io::Result<Option<(i64, usize)>> {
    let mut stmt = connection
        .prepare_cached(frozen_boundary_sql!("?1", "b.end_ordinal,"))
        .map_err(io::Error::other)?;
    let row = stmt
        .query_row([task_id], |row| {
            let end: i64 = row.get(0)?;
            let count: i64 = row.get(1)?;
            Ok((end, count))
        })
        .optional()
        .map_err(io::Error::other)?;
    row.map(|(end, count)| {
        usize::try_from(count)
            .map(|count| (end, count))
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
    })
    .transpose()
}

/// Raw SQLite segment row holding unparsed `handoff_meta` bytes so callers can
/// release the global SQLite mutex before running `serde_json::from_slice`.
pub(in crate::runtime_work::store) struct RawHandoffSegmentRow {
    task_id: String,
    segment_seq: i64,
    segment_id: String,
    runtime: String,
    provider_instance_id: Option<String>,
    provider_revision: Option<String>,
    model_label: String,
    native_session_id: Option<String>,
    baseline_commit_oid: Option<String>,
    start_ordinal: Option<i64>,
    end_ordinal: Option<i64>,
    source_client_message_id: Option<String>,
    request_fingerprint: Option<String>,
    first_turn_id: Option<String>,
    launch_token: Option<String>,
    execution_state: HandoffExecutionState,
    handoff_reason: String,
    raw_meta: Option<Vec<u8>>,
    started_at: i64,
    ended_at: Option<i64>,
}

// Keep the original launcher private even when a legacy writer drops it
// from task metadata. Never include the executable in segment responses.
const PRIVATE_LAUNCH: &str = "_localClaudeLaunch";

pub(super) fn recover_legacy_settings(
    task: &mut PersistedRuntimeTask,
    bytes: &[u8],
    launched: bool,
) -> io::Result<()> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid legacy handoff configuration",
        )
    };
    let meta: serde_json::Map<String, Value> =
        serde_json::from_slice(bytes).map_err(|_| invalid())?;
    let handle = task.runtime_handle.as_object_mut().ok_or_else(invalid)?;
    let parse = |value: &Value| {
        value
            .as_str()
            .and_then(HandoffTaskMetadataPatch::canonical_permission)
            .ok_or_else(invalid)
    };
    let initial = meta.get("permissionProfile").map(parse).transpose()?;
    let mut current = None;
    let request = crate::runtime_work::util::execution_request_field(handle);
    for key in ["runtime_permission_profile", "runtimePermissionProfile"] {
        if let Some(value) = request.and_then(|req| req.get(key)) {
            let saved = parse(value)?;
            if current.is_some_and(|profile| profile != saved) {
                return Err(invalid());
            }
            current = Some(saved);
        }
    }
    // The first launch is pinned. A later admitted Codex turn may carry a
    // different owner-selected policy in the persisted execution request.
    if current.is_some() && current != initial && (!launched || task.runtime != "codex") {
        return Err(invalid());
    }
    if let Some(profile) = current.or(initial) {
        if task.runtime != "codex"
            && profile != crate::agents::CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE
        {
            return Err(invalid());
        }
        handle.insert("runtimePermissionProfile".into(), Value::from(profile));
    }
    if let Some(launch) = meta.get(PRIVATE_LAUNCH) {
        if task.runtime != "claude_code" {
            return Err(invalid());
        }
        let (executable, mode) = claude_launch_settings(launch)?;
        for (field, value) in [
            ("runtimeExecutablePath", executable),
            ("claudePermissionMode", mode),
        ] {
            if let Some(text) = value {
                handle.insert(field.into(), Value::from(text));
            }
        }
    }
    // Legacy supervisors have no trigger or consent record. Never start an
    // automatic review until the owner explicitly configures it again.
    if let Some(supervisor) = task.supervisor.as_mut() {
        supervisor.trigger_mode =
            crate::runtime_work::supervisor_review::TRIGGER_MODE_MANUAL.into();
    }
    Ok(())
}

fn claude_launch_settings(launch: &Value) -> io::Result<(Option<&str>, Option<&str>)> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid Claude handoff settings",
        )
    };
    let field = |name: &str| match launch.get(name).ok_or_else(invalid)? {
        Value::Null => Ok(None),
        Value::String(text) if !text.trim().is_empty() => Ok(Some(text.as_str())),
        _ => Err(invalid()),
    };
    let mode = field("mode")?;
    if mode.is_some_and(|text| !HandoffTaskMetadataPatch::valid_claude_mode(text)) {
        return Err(invalid());
    }
    Ok((field("executable")?, mode))
}

impl HandoffSegmentRecord {
    pub(in crate::runtime_work) fn claude_retry_settings(
        &self,
    ) -> io::Result<(Option<&str>, Option<&str>)> {
        let launch = self.private_launch.as_ref().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "Missing Claude handoff settings",
            )
        })?;
        claude_launch_settings(launch)
    }
}

impl RawHandoffSegmentRow {
    fn build(self, mut handoff_meta: Option<Value>) -> HandoffSegmentRecord {
        let mut launch = None;
        if let Some(meta) = handoff_meta.as_mut().and_then(Value::as_object_mut) {
            launch = meta.remove(PRIVATE_LAUNCH);
            meta.remove("claudePermissionMode");
            if self.runtime == "claude_code"
                && launch
                    .as_ref()
                    .is_some_and(|settings| settings["mode"] == "plan")
            {
                // The picker needs the session restriction, never the executable path.
                meta.insert("claudePermissionMode".into(), Value::from("plan"));
            }
        }
        HandoffSegmentRecord {
            private_launch: launch,
            task_id: self.task_id,
            segment_seq: self.segment_seq,
            segment_id: self.segment_id,
            runtime: self.runtime,
            provider_instance_id: self.provider_instance_id,
            provider_revision: self.provider_revision,
            model_label: self.model_label,
            native_session_id: self.native_session_id,
            baseline_commit_oid: self.baseline_commit_oid,
            start_ordinal: self.start_ordinal,
            end_ordinal: self.end_ordinal,
            source_client_message_id: self.source_client_message_id,
            request_fingerprint: self.request_fingerprint,
            first_turn_id: self.first_turn_id,
            launch_token: self.launch_token,
            execution_state: self.execution_state,
            handoff_reason: self.handoff_reason,
            handoff_meta,
            started_at: self.started_at,
            ended_at: self.ended_at,
        }
    }

    /// Converts a raw row while isolating malformed `handoff_meta` JSON so one
    /// corrupt historical row cannot block startup recovery of healthy siblings.
    pub(in crate::runtime_work::store) fn into_record_tolerant(mut self) -> HandoffSegmentRecord {
        let handoff_meta = self.raw_meta.take().and_then(|bytes| {
            serde_json::from_slice(&bytes)
                .map_err(|error| {
                    crate::logging::log_executor_event(
                        "isolating corrupt handoff segment metadata",
                        &[
                            ("task_id", self.task_id.clone()),
                            ("segment_id", self.segment_id.clone()),
                            ("error", error.to_string()),
                        ],
                    );
                })
                .ok()
        });
        self.build(handoff_meta)
    }
}

fn read_raw_segment_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawHandoffSegmentRow> {
    let raw_state: String = row.get(15)?;
    let execution_state = HandoffExecutionState::parse(&raw_state).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(15, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(RawHandoffSegmentRow {
        task_id: row.get(0)?,
        segment_seq: row.get(1)?,
        segment_id: row.get(2)?,
        runtime: row.get(3)?,
        provider_instance_id: row.get(4)?,
        provider_revision: row.get(5)?,
        model_label: row.get(6)?,
        native_session_id: row.get(7)?,
        baseline_commit_oid: row.get(8)?,
        start_ordinal: row.get(9)?,
        end_ordinal: row.get(10)?,
        source_client_message_id: row.get(11)?,
        request_fingerprint: row.get(12)?,
        first_turn_id: row.get(13)?,
        launch_token: row.get(14)?,
        execution_state,
        handoff_reason: row.get(16)?,
        raw_meta: row.get(17)?,
        started_at: row.get(18)?,
        ended_at: row.get(19)?,
    })
}

const SELECT_COLUMNS: &str = "task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at";

// Seek both sides of a retry by the failed attempt's IDs. Starting from
// visible positions would walk the entire task while holding the writer.
const RETIRE_RETRY_PRESENTATIONS: &str =
    "UPDATE runtime_work_presentations INDEXED BY runtime_work_presentation_id
     SET payload = CAST(json_set(CAST(payload AS TEXT), '$.ensureVisible', json('false')) AS BLOB)
     WHERE task_id = ?1 AND client_id IN (
         SELECT json_extract(CAST(m.payload AS TEXT), '$.clientUserMessageId')
         FROM runtime_work_messages m INDEXED BY runtime_work_messages_by_turn
         CROSS JOIN runtime_work_visible_messages v
           ON v.task_id=m.task_id AND v.ordinal=m.ordinal
         WHERE m.task_id=?1 AND m.turn_id=?2
           AND json_extract(CAST(m.payload AS TEXT),'$.role')='user'
         UNION ALL
         SELECT COALESCE(?3, source_client_message_id)
         FROM runtime_work_handoff_segments
         WHERE task_id=?1 AND segment_id=?4
     ) RETURNING ordinal";

const SELECT_ACTIVE_SEGMENT_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 ORDER BY segment_seq DESC LIMIT 1";
const SELECT_PREVIOUS_SEGMENT_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 ORDER BY segment_seq DESC LIMIT 1 OFFSET 1";
const SELECT_SEGMENT_BY_CLIENT_MSG_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 AND source_client_message_id = ?2";
const SELECT_SEGMENT_BY_ID_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 AND segment_id = ?2";
// Each divider needs its own record and the preceding session. Drive all seeks
// from the returned page, including the first turn of a retried segment.
const PAGE_SEGMENTS: &str = "
    WITH anchors AS MATERIALIZED (SELECT value FROM json_each(?2)),
    hits(seq) AS (
        SELECT MAX(segment_seq) FROM runtime_work_handoff_segments WHERE task_id = ?1
        UNION ALL
        SELECT segment_seq FROM anchors a CROSS JOIN runtime_work_handoff_segments s
        WHERE s.task_id = ?1 AND s.source_client_message_id = a.value
        UNION ALL
        SELECT segment_seq FROM anchors a CROSS JOIN runtime_work_handoff_segments s
        WHERE s.task_id = ?1 AND s.first_turn_id = a.value
        UNION ALL
        SELECT segment_seq FROM anchors a CROSS JOIN runtime_work_handoff_segments s
        WHERE s.task_id = ?1 AND (CASE WHEN json_valid(CAST(handoff_meta AS TEXT)) THEN json_extract(CAST(handoff_meta AS TEXT), '$.retryClientMessageId') END) = a.value
    ), wanted(seq) AS (SELECT seq FROM hits UNION SELECT seq - 1 FROM hits)
    SELECT {columns} FROM wanted CROSS JOIN runtime_work_handoff_segments s
    WHERE s.task_id = ?1 AND s.segment_seq = wanted.seq ORDER BY s.segment_seq";

// Read only the requested rows plus the active segment in the same snapshot.
// The active id must not be inferred from the last visible (possibly old) row.
const VISIBLE_SEGMENTS: &str = "
    WITH wanted(seq) AS (
        SELECT value FROM json_each(?2)
        UNION SELECT MAX(segment_seq) FROM runtime_work_handoff_segments WHERE task_id = ?1
    )
    SELECT {columns} FROM wanted CROSS JOIN runtime_work_handoff_segments s
    WHERE s.task_id = ?1 AND s.segment_seq = wanted.seq ORDER BY s.segment_seq";

const SELECT_SEGMENTS_FOR_TASK_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 ORDER BY segment_seq ASC";

fn query_active_segment(
    connection: &Connection,
    task_id: &str,
) -> io::Result<Option<HandoffSegmentRecord>> {
    let mut stmt = connection
        .prepare_cached(SELECT_ACTIVE_SEGMENT_SQL)
        .map_err(io::Error::other)?;
    let raw = stmt
        .query_row([task_id], read_raw_segment_row)
        .optional()
        .map_err(io::Error::other)?;
    Ok(raw.map(RawHandoffSegmentRow::into_record_tolerant))
}

fn query_segment_by_client_msg(
    connection: &Connection,
    task_id: &str,
    client_message_id: &str,
) -> io::Result<Option<HandoffSegmentRecord>> {
    let mut stmt = connection
        .prepare_cached(SELECT_SEGMENT_BY_CLIENT_MSG_SQL)
        .map_err(io::Error::other)?;
    let raw = stmt
        .query_row(params![task_id, client_message_id], read_raw_segment_row)
        .optional()
        .map_err(io::Error::other)?;
    Ok(raw.map(RawHandoffSegmentRow::into_record_tolerant))
}

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn handoff_retry_bytes(
        &self,
        task: &str,
        segment: &str,
    ) -> io::Result<Option<Vec<u8>>> {
        self.connection
            .query_row(
                "SELECT retry_input FROM runtime_work_handoff_segments
            WHERE task_id=?1 AND segment_id=?2 AND native_session_id IS NULL AND ended_at IS NULL",
                params![task, segment],
                |row| row.get(0),
            )
            .map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn used_acp_provider(
        &self,
        task: &str,
        instance: &str,
        revision: &str,
    ) -> io::Result<bool> {
        self.connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM runtime_work_handoff_segments
                 INDEXED BY runtime_work_handoff_acp_provider
                 WHERE task_id = ?1 AND runtime = 'acp'
                   AND provider_instance_id = ?2 AND provider_revision = ?3)",
                [task, instance, revision],
                |row| row.get(0),
            )
            .map_err(io::Error::other)
    }

    /// Fetch only the native identities needed for permanent deletion, newest first.
    pub(in crate::runtime_work::store) fn archived_codex_history(
        &self,
        task: &str,
    ) -> io::Result<Vec<String>> {
        let mut statement = self
            .connection
            .prepare_cached(
                "SELECT s.native_session_id, EXISTS (
                SELECT 1 FROM runtime_work_handoff_segments AS other
                WHERE other.native_session_id = s.native_session_id
                  AND other.runtime = 'codex' COLLATE NOCASE AND other.ended_at IS NOT NULL
                  AND other.task_id <> s.task_id
             )
             FROM runtime_work_handoff_segments AS s INDEXED BY runtime_work_handoff_codex_by_task
             WHERE s.task_id = ?1 AND s.runtime = 'codex' COLLATE NOCASE
               AND s.ended_at IS NOT NULL AND s.native_session_id IS NOT NULL
             ORDER BY s.segment_seq DESC",
            )
            .map_err(io::Error::other)?;
        let rows = statement
            .query_map([task], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
            })
            .map_err(io::Error::other)?;
        let mut threads = Vec::new();
        for row in rows {
            let (thread, shared) = row.map_err(io::Error::other)?;
            if shared || thread.is_empty() || thread.trim() != thread {
                return Err(io::Error::other("Ambiguous archived Codex thread identity"));
            }
            threads.push(thread);
        }
        Ok(threads)
    }

    // Probe only IDs on the native catalog page, including threads from earlier app runs.
    pub(in crate::runtime_work::store) fn frozen_codex_threads(
        &self,
        ids: &[&str],
    ) -> io::Result<std::collections::HashSet<String>> {
        let mut stmt = self
            .connection
            .prepare_cached(
                "SELECT candidate.value FROM json_each(?1) AS candidate
             WHERE EXISTS (SELECT 1 FROM runtime_work_handoff_segments
                 WHERE native_session_id = candidate.value
                   AND runtime = 'codex' COLLATE NOCASE AND ended_at IS NOT NULL)",
            )
            .map_err(io::Error::other)?;
        let ids = serde_json::to_string(ids).map_err(io::Error::other)?;
        let rows = stmt
            .query_map([ids], |row| row.get(0))
            .map_err(io::Error::other)?;
        rows.collect::<Result<_, _>>().map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn handoff_page_rows(
        &self,
        task_id: &str,
        anchors: &str,
    ) -> io::Result<Vec<RawHandoffSegmentRow>> {
        static SQL: std::sync::LazyLock<String> =
            std::sync::LazyLock::new(|| PAGE_SEGMENTS.replace("{columns}", SELECT_COLUMNS));
        self.handoff_rows_by_keys(&SQL, task_id, anchors)
    }

    fn handoff_rows_by_keys(
        &self,
        sql: &str,
        task_id: &str,
        keys: &str,
    ) -> io::Result<Vec<RawHandoffSegmentRow>> {
        let mut stmt = self
            .connection
            .prepare_cached(sql)
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map(params![task_id, keys], read_raw_segment_row)
            .map_err(io::Error::other)?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn handoff_segment_raw_rows_for_task(
        &self,
        task_id: &str,
        sequences: Option<&str>,
    ) -> io::Result<Vec<RawHandoffSegmentRow>> {
        if let Some(keys) = sequences {
            static SQL: std::sync::LazyLock<String> =
                std::sync::LazyLock::new(|| VISIBLE_SEGMENTS.replace("{columns}", SELECT_COLUMNS));
            return self.handoff_rows_by_keys(&SQL, task_id, keys);
        }
        let mut stmt = self
            .connection
            .prepare_cached(SELECT_SEGMENTS_FOR_TASK_SQL)
            .map_err(io::Error::other)?;
        let rows = stmt
            .query_map([task_id], read_raw_segment_row)
            .map_err(io::Error::other)?;
        rows.map(|row| row.map_err(io::Error::other)).collect()
    }

    pub(in crate::runtime_work::store) fn handoff_segment_raw_by_id(
        &self,
        task_id: &str,
        segment_id: &str,
    ) -> io::Result<Option<RawHandoffSegmentRow>> {
        let mut stmt = self
            .connection
            .prepare_cached(SELECT_SEGMENT_BY_ID_SQL)
            .map_err(io::Error::other)?;
        stmt.query_row(params![task_id, segment_id], read_raw_segment_row)
            .optional()
            .map_err(io::Error::other)
    }

    #[cfg(test)]
    pub(in crate::runtime_work::store) fn handoff_segments_for_task(
        &self,
        task_id: &str,
    ) -> io::Result<Vec<HandoffSegmentRecord>> {
        Ok(self
            .handoff_segment_raw_rows_for_task(task_id, None)?
            .into_iter()
            .map(RawHandoffSegmentRow::into_record_tolerant)
            .collect())
    }

    pub(in crate::runtime_work::store) fn previous_handoff_segment(
        &self,
        task_id: &str,
    ) -> io::Result<Option<HandoffSegmentRecord>> {
        let mut stmt = self
            .connection
            .prepare_cached(SELECT_PREVIOUS_SEGMENT_SQL)
            .map_err(io::Error::other)?;
        let raw = stmt
            .query_row([task_id], read_raw_segment_row)
            .optional()
            .map_err(io::Error::other)?;
        Ok(raw.map(RawHandoffSegmentRow::into_record_tolerant))
    }

    pub(in crate::runtime_work::store) fn active_handoff_attempt(
        &self,
        task_id: &str,
    ) -> io::Result<Option<HandoffAttempt>> {
        self.connection
            .prepare_cached(
                "SELECT segment_id, first_turn_id, CASE WHEN runtime='claude_code' THEN native_session_id END
                 FROM runtime_work_handoff_segments WHERE task_id = ?1 ORDER BY segment_seq DESC LIMIT 1",
            )
            .map_err(io::Error::other)?
            .query_row([task_id], |row| Ok(HandoffAttempt {
                segment_id: row.get(0)?,
                first_turn_id: row.get(1)?,
                claude_session_id: row.get(2)?,
            }))
            .optional()
            .map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn active_handoff_segment_raw(
        &self,
        task_id: &str,
    ) -> io::Result<Option<RawHandoffSegmentRow>> {
        let mut stmt = self
            .connection
            .prepare_cached(SELECT_ACTIVE_SEGMENT_SQL)
            .map_err(io::Error::other)?;
        stmt.query_row([task_id], read_raw_segment_row)
            .optional()
            .map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn handoff_segment_raw_by_client_message(
        &self,
        task_id: &str,
        client_message_id: &str,
    ) -> io::Result<Option<RawHandoffSegmentRow>> {
        let mut stmt = self
            .connection
            .prepare_cached(SELECT_SEGMENT_BY_CLIENT_MSG_SQL)
            .map_err(io::Error::other)?;
        stmt.query_row(params![task_id, client_message_id], read_raw_segment_row)
            .optional()
            .map_err(io::Error::other)
    }

    #[cfg(test)]
    pub(in crate::runtime_work::store) fn active_handoff_segment(
        &self,
        task_id: &str,
    ) -> io::Result<Option<HandoffSegmentRecord>> {
        query_active_segment(&self.connection, task_id)
    }

    pub(in crate::runtime_work::store) fn frozen_handoff_end_and_count(
        &self,
        task_id: &str,
    ) -> io::Result<Option<(i64, usize)>> {
        frozen_end_and_count_in_tx(&self.connection, task_id)
    }

    #[cfg(test)]
    pub(in crate::runtime_work::store) fn commit_handoff_segment(
        &mut self,
        request: &HandoffCommitRequest,
    ) -> io::Result<HandoffCommitOutcome> {
        let mut prepared = prepare_materialized_messages(request.materialize_messages.clone())?;
        self.commit_handoff_segment_prepared(request, &mut prepared, &mut BTreeSet::new(), None)
    }

    pub(in crate::runtime_work::store) fn commit_handoff_segment_prepared(
        &mut self,
        request: &HandoffCommitRequest,
        prepared_messages: &mut PreparedHistory,
        retired_prompts: &mut BTreeSet<usize>,
        mut sync_ctx: Option<(&mut u64, &str)>,
    ) -> io::Result<HandoffCommitOutcome> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;

        // 1. Check idempotent replay first with strict request fingerprint check.
        if let Some(client_msg_id) = request.source_client_message_id.as_deref() {
            if let Some(existing) =
                query_segment_by_client_msg(&tx, &request.task_id, client_msg_id)?
            {
                if existing.request_fingerprint.as_deref()
                    != Some(request.request_fingerprint.as_str())
                {
                    return Ok(HandoffCommitOutcome::IdempotencyConflict);
                }
                return Ok(HandoffCommitOutcome::Replayed(existing));
            }
        }

        // 2. CAS check expected_segment_id against current active segment BEFORE any writes.
        // Also reject committing over an unfinished `pending_launch` or `running` segment
        // so no prior segment can be left orphaned in `runtime_work_handoff_segments_unfinished`.
        let current = query_active_segment(&tx, &request.task_id)?;
        if let Some(active) = current.as_ref() {
            if matches!(
                active.execution_state,
                HandoffExecutionState::PendingLaunch | HandoffExecutionState::Running
            ) {
                return Ok(HandoffCommitOutcome::SegmentConflict {
                    actual_segment_id: Some(active.segment_id.clone()),
                });
            }
        }
        let cas_valid = match (&current, request.expected_segment_id.as_deref()) {
            (None, None) | (None, Some("initial")) => true,
            (None, Some(expected)) if expected == request.initial_segment.segment_id => true,
            (Some(active), expected) => expected == Some(active.segment_id.as_str()),
            _ => false,
        };
        if !cas_valid {
            return Ok(HandoffCommitOutcome::SegmentConflict {
                actual_segment_id: current.map(|seg| seg.segment_id),
            });
        }

        // The global generation may legitimately advance during export. Only
        // publish if the original task snapshot still owns this segment.
        let transition = if let Some(patch) = request.task_metadata_patch.as_ref() {
            let (persisted, _) = read_task_metadata(&tx, &request.task_id)?.ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    "Runtime task row missing during atomic handoff commit",
                )
            })?;
            // Re-verify mutable archive/interaction preconditions inside the IMMEDIATE tx
            // so concurrent archive/approval writes cannot race past Phase 1 checks.
            if persisted.archived {
                return Ok(HandoffCommitOutcome::TaskRestricted(
                    "Cannot switch execution tools on an archived task".to_owned(),
                ));
            }
            if persisted
                .interaction_status
                .as_deref()
                .is_some_and(|status| !status.trim().is_empty())
            {
                return Ok(HandoffCommitOutcome::PendingInteraction);
            }
            if persisted.snapshot_revision != patch.source_revision
                || persisted.runtime != request.initial_segment.runtime
            {
                return Ok(HandoffCommitOutcome::SegmentConflict {
                    actual_segment_id: persisted.active_segment_id,
                });
            }
            Some((patch, persisted))
        } else {
            None
        };

        let next_generation = if let Some((expected_generation, _)) = sync_ctx.as_ref() {
            let next_gen = expected_generation
                .checked_add(1)
                .ok_or_else(|| io::Error::other("Runtime work storage generation exhausted"))?;
            if tx
                .execute(
                    "UPDATE runtime_work_import SET generation = ?1 WHERE generation = ?2",
                    params![next_gen, **expected_generation],
                )
                .map_err(io::Error::other)?
                != 1
            {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Runtime work data changed on another writer",
                ));
            }
            super::record_change(&tx, next_gen, &[request.task_id.as_str()], false)?;
            Some(next_gen)
        } else {
            None
        };

        // 3. Materialize pre-serialized outgoing Codex messages atomically inside the tx
        // after CAS passes, retire any sync-enrolled portable shadow rows from
        // `runtime_work_visible_messages` (preserving `runtime_work_messages` for FKs),
        // derive the true frozen end_ordinal, and read `runtime_work_tasks.message_count`
        // via an O(log T) PK lookup (zero `COUNT(*)` scans, zero triggers).
        let outgoing_runtime = current
            .as_ref()
            .map(|seg| seg.runtime.as_str())
            .unwrap_or(request.initial_segment.runtime.as_str());
        let prev_frozen_end = frozen_end_ordinal_in_tx(&tx, &request.task_id)?;
        let sql_max_ordinal = materialize_messages_in_tx(
            &tx,
            &request.task_id,
            outgoing_runtime,
            prev_frozen_end,
            prepared_messages,
        )?;
        let actual_frozen_end = sql_max_ordinal.or(request.freeze_outgoing_end_ordinal);
        let cumulative_frozen_count = task_message_count_in_tx(&tx, &request.task_id)?;
        let actual_new_start = actual_frozen_end
            .map(|ord| ord + 1)
            .or(request.new_start_ordinal);

        let next_seq = match &current {
            None => {
                // Materialize frozen initial seg-0 for legacy single-segment tasks.
                let seed = &request.initial_segment;
                let end_ordinal = actual_frozen_end.or(seed.end_ordinal);
                let session_id = request
                    .freeze_outgoing_session_id
                    .as_deref()
                    .or(seed.native_session_id.as_deref());
                tx.execute(
                    "INSERT INTO runtime_work_handoff_segments (
                        task_id, segment_seq, segment_id, runtime, provider_instance_id,
                        provider_revision, model_label, native_session_id, baseline_commit_oid,
                        start_ordinal, end_ordinal, frozen_message_count, source_client_message_id,
                        request_fingerprint, first_turn_id, launch_token, execution_state,
                        handoff_reason, handoff_meta, started_at, ended_at
                     ) VALUES (?1, 0, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, NULL, NULL, NULL,
                               'completed', 'initial', NULL, ?12, ?13)",
                    params![
                        request.task_id,
                        seed.segment_id,
                        seed.runtime,
                        seed.provider_instance_id,
                        seed.provider_revision,
                        seed.model_label,
                        session_id,
                        seed.baseline_commit_oid,
                        seed.start_ordinal,
                        end_ordinal,
                        cumulative_frozen_count,
                        seed.started_at,
                        request.now_ms,
                    ],
                )
                .map_err(io::Error::other)?;
                1_i64
            }
            Some(active) => {
                let frozen_session = request
                    .freeze_outgoing_session_id
                    .as_deref()
                    .or(active.native_session_id.as_deref());
                let frozen_end = actual_frozen_end.or(active.end_ordinal);
                let finalized_state =
                    if active.execution_state == HandoffExecutionState::RecoveryRequired {
                        HandoffExecutionState::Failed.as_str()
                    } else {
                        active.execution_state.as_str()
                    };
                tx.execute(
                    "UPDATE runtime_work_handoff_segments
                     SET ended_at = COALESCE(ended_at, ?3), retry_input = NULL,
                         end_ordinal = COALESCE(?4, end_ordinal),
                         frozen_message_count = ?5,
                         native_session_id = COALESCE(native_session_id, ?6),
                         execution_state = ?7
                     WHERE task_id = ?1 AND segment_seq = ?2",
                    params![
                        request.task_id,
                        active.segment_seq,
                        request.now_ms,
                        frozen_end,
                        cumulative_frozen_count,
                        frozen_session,
                        finalized_state,
                    ],
                )
                .map_err(io::Error::other)?;
                active.segment_seq + 1
            }
        };

        let meta_bytes = request
            .handoff_meta
            .as_ref()
            .map(|meta| {
                if let Some(patch) = request
                    .task_metadata_patch
                    .as_ref()
                    .filter(|p| p.runtime == "claude_code")
                {
                    let mut saved = meta.clone();
                    saved[PRIVATE_LAUNCH] = serde_json::json!({
                        "executable":patch.claude_executable,
                        "mode":patch.claude_mode,
                    });
                    serde_json::to_vec(&saved)
                } else {
                    serde_json::to_vec(meta)
                }
            })
            .transpose()?;
        tx.execute(
            "INSERT INTO runtime_work_handoff_segments (
                task_id, segment_seq, segment_id, runtime, provider_instance_id,
                provider_revision, model_label, native_session_id, baseline_commit_oid,
                start_ordinal, end_ordinal, source_client_message_id, request_fingerprint,
                first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta,
                started_at, ended_at, retry_input
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, ?9, NULL, ?10, ?11, ?12, ?13,
                       'pending_launch', ?14, ?15, ?16, NULL, ?17)",
            params![
                request.task_id,
                next_seq,
                request.new_segment_id,
                request.new_runtime,
                request.new_provider_instance_id,
                request.new_provider_revision,
                request.new_model_label,
                request.baseline_commit_oid,
                actual_new_start,
                request.source_client_message_id,
                request.request_fingerprint,
                request.first_turn_id,
                request.launch_token,
                request.handoff_reason,
                meta_bytes,
                request.now_ms,
                request.retry_input,
            ],
        )
        .map_err(io::Error::other)?;

        if let Some(account_scope) = Self::enrollment_on(&tx, &request.task_id)? {
            portable_sync_feed::register_handoff_lineage_segment(
                &tx,
                &request.task_id,
                &request.new_segment_id,
                &account_scope,
                &request.new_runtime,
                request.new_provider_instance_id.as_deref(),
                &request.first_turn_id,
            )?;
        }

        let committed = query_active_segment(&tx, &request.task_id)?
            .ok_or_else(|| io::Error::other("Committed handoff segment missing"))?;
        let handoff_count = u64::try_from(next_seq).unwrap_or(0);
        let mut next_generation = next_generation;
        if let Some((patch, mut persisted)) = transition {
            next_generation =
                record_handoff_delta(&tx, &request.task_id, next_generation, retired_prompts)?;
            persisted.runtime = patch.runtime.clone();
            persisted.thread_id = None;
            if let Some(supervisor) = persisted.supervisor.as_mut() {
                supervisor.start_handoff_segment();
            }
            persisted.active_segment_id = Some(committed.segment_id.clone());
            persisted.active_segment_seq = Some(committed.segment_seq);
            persisted.handoff_count = handoff_count;
            persisted.updated_at = request.now_ms;
            if let Some((_, next_snapshot_rev)) = sync_ctx.as_ref() {
                persisted.snapshot_revision = Some((*next_snapshot_rev).to_owned());
            }
            patch.apply_to_handle(&mut persisted.runtime_handle);
            if let Some(handle) = persisted.runtime_handle.as_object_mut() {
                handle.remove("messages");
                handle.remove("userMessagePresentations");
                handle.remove(super::ROLE_RECEIPTS_FIELD);
            }
            let metadata_bytes = serde_json::to_vec(&persisted)?;
            let updated_rows = tx
                .execute(
                    "UPDATE runtime_work_tasks
                     SET metadata = ?2, has_messages = 1
                     WHERE task_id = ?1",
                    params![request.task_id, metadata_bytes],
                )
                .map_err(io::Error::other)?;
            if updated_rows != 1 {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "Runtime task row missing during atomic handoff commit",
                ));
            }
        }
        tx.commit().map_err(io::Error::other)?;
        if let (Some((expected_generation, _)), Some(next_gen)) =
            (sync_ctx.as_mut(), next_generation)
        {
            **expected_generation = next_gen;
        }
        Ok(HandoffCommitOutcome::Committed {
            segment: committed,
            handoff_count,
        })
    }

    /// Transitions a committed segment strictly from `pending_launch` -> `running`
    /// only when the launch_token still matches (never overwrites a fast `failed` state).
    pub(in crate::runtime_work::store) fn mark_handoff_segment_running(
        &self,
        task_id: &str,
        segment_id: &str,
        launch_token: &str,
    ) -> io::Result<bool> {
        let updated = self
            .connection
            .execute(
                "UPDATE runtime_work_handoff_segments
                 SET execution_state = 'running'
                 WHERE task_id = ?1 AND segment_id = ?2
                   AND execution_state = 'pending_launch'
                   AND launch_token = ?3",
                params![task_id, segment_id, launch_token],
            )
            .map_err(io::Error::other)?;
        Ok(updated == 1)
    }

    /// Explicit recovery transition: `recovery_required | failed` -> `pending_launch`
    /// with a fresh `launch_token` and a fresh `first_turn_id` (updated atomically in
    /// both `runtime_work_handoff_segments` and `runtime_work_portable_lineage_segments`)
    /// so retried Claude/ACP outcomes never collide with a failed attempt's operation ID.
    #[cfg(test)]
    pub(in crate::runtime_work::store) fn prepare_handoff_segment_for_retry(
        &mut self,
        task_id: &str,
        expected_attempt: (&str, &str),
        new_launch_token: &str,
        new_first_turn_id: &str,
        new_source_client_message_id: Option<&str>,
    ) -> io::Result<bool> {
        let (updated, _, _) = self.prepare_handoff_segment_for_retry_with_gen(
            task_id,
            expected_attempt,
            new_launch_token,
            new_first_turn_id,
            new_source_client_message_id,
            None,
        )?;
        Ok(updated)
    }

    pub(in crate::runtime_work::store) fn prepare_handoff_segment_for_retry_with_gen(
        &mut self,
        task_id: &str,
        (segment_id, expected_first_turn_id): (&str, &str),
        new_launch_token: &str,
        new_first_turn_id: &str,
        new_source_client_message_id: Option<&str>,
        mut expected_generation: Option<&mut u64>,
    ) -> io::Result<(bool, Option<String>, Vec<usize>)> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        // Re-verify archive/interaction preconditions inside the IMMEDIATE tx before
        // mutating segment state or retiring any orphaned visible rows (TOCTOU guard).
        let task_meta_bytes: Option<Vec<u8>> = tx
            .query_row(
                "SELECT metadata FROM runtime_work_tasks WHERE task_id = ?1",
                [task_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(io::Error::other)?;
        let Some(bytes) = task_meta_bytes else {
            return Ok((false, None, Vec::new()));
        };
        let persisted = serde_json::from_slice::<super::PersistedRuntimeTask>(&bytes)
            .map_err(io::Error::other)?;
        if persisted.archived
            || persisted
                .interaction_status
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
        {
            return Ok((false, None, Vec::new()));
        }
        let existing_row: Option<(Option<Vec<u8>>, Option<String>)> = tx
            .query_row(
                "SELECT handoff_meta, first_turn_id FROM runtime_work_handoff_segments
                 WHERE task_id = ?1 AND segment_id = ?2 AND ended_at IS NULL
                   AND segment_seq = (SELECT MAX(segment_seq) FROM runtime_work_handoff_segments WHERE task_id = ?1)",
                params![task_id, segment_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(io::Error::other)?;
        let Some((existing_meta_bytes, prev_first_turn_id)) = existing_row else {
            return Ok((false, None, Vec::new()));
        };
        // The IMMEDIATE transaction also fences a second window whose retry
        // arrived after the first window already retried and failed again.
        if prev_first_turn_id.as_deref() != Some(expected_first_turn_id) {
            return Ok((false, None, Vec::new()));
        }
        // History can display a damaged row. Retrying it must never discard stored policy.
        let bytes = existing_meta_bytes.as_deref().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "Missing handoff metadata")
        })?;
        let mut meta: serde_json::Map<String, Value> = serde_json::from_slice(bytes)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let previous_retry_id = meta
            .get("retryClientMessageId")
            .map(|id| {
                id.as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| io::Error::other("Invalid previous retry message"))
            })
            .transpose()?;
        let next_meta_bytes = if let Some(retry_msg_id) = new_source_client_message_id {
            let attempt = meta
                .get("retryAttempt")
                .map_or(Some(0), Value::as_u64)
                .and_then(|n| n.checked_add(1))
                .ok_or_else(|| io::Error::other("Invalid handoff attempt"))?;
            meta.insert("retryAttempt".to_owned(), Value::from(attempt));
            meta.insert("retryClientMessageId".to_owned(), Value::from(retry_msg_id));
            Some(serde_json::to_vec(&meta)?)
        } else {
            existing_meta_bytes
        };
        let updated = tx
            .execute(
                "UPDATE runtime_work_handoff_segments
                 SET execution_state = 'pending_launch',
                     launch_token = ?3,
                     first_turn_id = ?4,
                     source_client_message_id = COALESCE(source_client_message_id, ?5),
                     handoff_meta = ?6
                 WHERE task_id = ?1 AND segment_id = ?2
                   AND execution_state IN ('recovery_required', 'failed')
                   AND native_session_id IS NULL",
                params![
                    task_id,
                    segment_id,
                    new_launch_token,
                    new_first_turn_id,
                    new_source_client_message_id,
                    next_meta_bytes,
                ],
            )
            .map_err(io::Error::other)?;
        let mut retired_presentations = Vec::new();
        let mut retired_turn_id: Option<String> = None;
        let mut next_generation: Option<u64> = None;
        if updated == 1 {
            // Retire any orphaned user-only row recorded by a failed Phase 3 launch attempt
            // for the previous unbound `first_turn_id` so retrying never duplicates the prompt.
            if let Some(old_turn) = prev_first_turn_id
                .as_deref()
                .filter(|old| !old.is_empty() && *old != new_first_turn_id)
            {
                let has_visible_turn: bool = tx
                    .query_row(
                        "SELECT EXISTS(
                             SELECT 1 FROM runtime_work_messages m
                             CROSS JOIN runtime_work_visible_messages v
                             WHERE m.task_id = ?1 AND m.turn_id = ?2
                               AND v.task_id = m.task_id AND v.ordinal = m.ordinal
                         )",
                        params![task_id, old_turn],
                        |row| row.get(0),
                    )
                    .map_err(io::Error::other)?;
                // Codex can persist a presentation without a cached message row.
                // Its native turn ID differs from the launch ID, so retire by the
                // attempt's client ID even when no shell transcript is visible.
                retired_presentations = tx
                    .prepare_cached(RETIRE_RETRY_PRESENTATIONS)
                    .map_err(io::Error::other)?
                    .query_map(
                        params![task_id, old_turn, previous_retry_id, segment_id],
                        |row| row.get::<_, usize>(0),
                    )
                    .map_err(io::Error::other)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(io::Error::other)?;
                if has_visible_turn {
                    super::visible_transcript::retire_turn(&tx, task_id, old_turn)?;
                }
                if has_visible_turn || !retired_presentations.is_empty() {
                    if let Some(expected_gen) = expected_generation.as_deref() {
                        let next_gen = expected_gen.checked_add(1).ok_or_else(|| {
                            io::Error::other("Runtime work storage generation exhausted")
                        })?;
                        if tx
                            .execute(
                                "UPDATE runtime_work_import SET generation = ?1 WHERE generation = ?2",
                                params![next_gen, *expected_gen],
                            )
                            .map_err(io::Error::other)?
                            != 1
                        {
                            return Err(io::Error::new(
                                io::ErrorKind::WouldBlock,
                                "Runtime work data changed on another writer",
                            ));
                        }
                        super::record_change(&tx, next_gen, &[task_id], false)?;
                        // A failed first turn normally owns the entire active suffix.
                        // Only emit a reset if no other visible message would be lost.
                        let active_empty = !has_visible_turn
                            || task_message_count_in_tx(&tx, task_id)?
                                == frozen_end_and_count_in_tx(&tx, task_id)?
                                    .map_or(0, |(_, count)| count as i64);
                        if active_empty && retired_presentations.len() <= 1 {
                            super::record_turn_change(
                                &tx,
                                next_gen,
                                None,
                                retired_presentations.first().copied(),
                                has_visible_turn,
                            )?;
                        }
                        next_generation = Some(next_gen);
                    }
                }
                retired_turn_id = Some(old_turn.to_owned());
            }
            tx.execute(
                "UPDATE runtime_work_portable_lineage_segments
                 SET first_turn_id = ?3
                 WHERE task_id = ?1 AND segment_id = ?2
                   AND binding_state = 'pending_first_turn'
                   AND native_session_id IS NULL",
                params![task_id, segment_id, new_first_turn_id],
            )
            .map_err(io::Error::other)?;
        }
        tx.commit().map_err(io::Error::other)?;
        if let (Some(expected_gen), Some(next_gen)) =
            (expected_generation.as_mut(), next_generation)
        {
            **expected_gen = next_gen;
        }
        Ok((updated == 1, retired_turn_id, retired_presentations))
    }
}

#[path = "handoff_segments_lifecycle.rs"]
mod lifecycle;
pub(super) use lifecycle::{
    commit_handoff_session_in_tx, recover_legacy_edits, revise_claude_session_in_tx,
};

#[cfg(test)]
#[path = "handoff_segments_tests.rs"]
mod tests;

// A turn delta has one presentation slot. Reserve contiguous generations for
// additional slots in the same transaction, with no per-prompt round trips.
fn record_handoff_delta(
    tx: &Connection,
    task: &str,
    generation: Option<u64>,
    ordinals: &BTreeSet<usize>,
) -> io::Result<Option<u64>> {
    if ordinals.len() <= 1 {
        let ordinal = ordinals.first().copied();
        if let Some(index) = ordinal {
            retire_revision_prompts(tx, task, index, 1)?;
        }
        if let Some(first) = generation {
            record_turn_change(tx, first, None, ordinal, true)?;
        }
        return Ok(generation);
    }
    // Use the same ordinal set for the local update and the peer deltas.
    let delta = serde_json::to_string(ordinals)?;
    retire_revision_prompts(tx, task, &delta, ordinals.len())?;
    let Some(first) = generation else {
        return Ok(None);
    };
    let last = first
        .checked_add((ordinals.len() - 1) as u64)
        .ok_or_else(|| io::Error::other("Runtime work storage generation exhausted"))?;
    tx.execute(
        "UPDATE runtime_work_import SET generation=?1 WHERE version=?2",
        params![last, INDEX_VERSION],
    )
    .map_err(io::Error::other)?;
    tx.execute(
        "INSERT INTO runtime_work_changes(generation,task_ids,metadata_changed)
        SELECT ?1+key,?2,0 FROM json_each(?3) WHERE key>0",
        params![first, serde_json::to_vec(&[task])?, delta],
    )
    .map_err(io::Error::other)?;
    tx.execute(
        "INSERT INTO runtime_work_turn_changes(generation,presentation_ordinal,clear_messages)
        SELECT ?1+key,value,key=0 FROM json_each(?2)",
        params![first, delta],
    )
    .map_err(io::Error::other)?;
    Ok(Some(last))
}
