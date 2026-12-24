// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::store::portable_sync_feed;

#[path = "handoff_segments_history.rs"]
mod history;
pub(in crate::runtime_work::store::sqlite) use history::first_frozen_message_payload_in_tx;
use history::{materialize_messages_in_tx, task_message_count_in_tx};
pub(in crate::runtime_work::store) use history::{
    prepare_materialized_messages, PreparedMaterializedMessage,
};

pub(super) const FROZEN_CODEX_INDEX: &str = "runtime_work_handoff_frozen_codex";
pub(super) const UNFINISHED_INDEX: &str = "runtime_work_handoff_segments_unfinished";

const SCHEMA: &str = "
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

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_frozen_codex
        ON runtime_work_handoff_segments(native_session_id)
        WHERE runtime = 'codex' COLLATE NOCASE AND ended_at IS NOT NULL;

    CREATE INDEX IF NOT EXISTS runtime_work_handoff_segments_unfinished
        ON runtime_work_handoff_segments(execution_state, task_id, segment_seq)
        WHERE execution_state IN ('pending_launch', 'running');
";

#[path = "handoff_segments_types.rs"]
mod types;
pub(crate) use types::{
    clear_session_scoped_handle_keys, HandoffCommitOutcome, HandoffCommitRequest,
    HandoffExecutionState, HandoffInitialSegmentSeed, HandoffSegmentRecord,
    HandoffTaskMetadataPatch,
};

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
    }
    Ok(())
}

pub(super) fn frozen_end_ordinal_in_tx(
    connection: &Connection,
    task_id: &str,
) -> io::Result<Option<i64>> {
    Ok(frozen_end_and_count_in_tx(connection, task_id)?.map(|(end, _)| end))
}

/// O(log S) PK lookup returning `(end_ordinal, frozen_message_count)` for the latest
/// frozen segment — zero `COUNT(*)` scans over `runtime_work_messages` on hot writes.
pub(super) fn frozen_end_and_count_in_tx(
    connection: &Connection,
    task_id: &str,
) -> io::Result<Option<(i64, usize)>> {
    let mut stmt = connection
        .prepare_cached(
            "SELECT end_ordinal, frozen_message_count FROM runtime_work_handoff_segments
             WHERE task_id = ?1 AND ended_at IS NOT NULL AND end_ordinal IS NOT NULL
             ORDER BY segment_seq DESC LIMIT 1",
        )
        .map_err(io::Error::other)?;
    let row = stmt
        .query_row([task_id], |row| {
            let end: i64 = row.get(0)?;
            let count: i64 = row.get(1)?;
            Ok((end, count))
        })
        .optional()
        .map_err(io::Error::other)?;
    Ok(row.map(|(end, count)| (end, usize::try_from(count).unwrap_or(0))))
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

impl RawHandoffSegmentRow {
    fn build(self, handoff_meta: Option<Value>) -> HandoffSegmentRecord {
        HandoffSegmentRecord {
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

const SELECT_ACTIVE_SEGMENT_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 ORDER BY segment_seq DESC LIMIT 1";
const SELECT_PREVIOUS_SEGMENT_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 ORDER BY segment_seq DESC LIMIT 1 OFFSET 1";
const SELECT_SEGMENT_BY_CLIENT_MSG_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 AND source_client_message_id = ?2";
const SELECT_SEGMENT_BY_ID_SQL: &str = "SELECT task_id, segment_seq, segment_id, runtime, provider_instance_id, provider_revision, model_label, native_session_id, baseline_commit_oid, start_ordinal, end_ordinal, source_client_message_id, request_fingerprint, first_turn_id, launch_token, execution_state, handoff_reason, handoff_meta, started_at, ended_at FROM runtime_work_handoff_segments WHERE task_id = ?1 AND segment_id = ?2";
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

    pub(in crate::runtime_work::store) fn handoff_segment_raw_rows_for_task(
        &self,
        task_id: &str,
    ) -> io::Result<Vec<RawHandoffSegmentRow>> {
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
            .handoff_segment_raw_rows_for_task(task_id)?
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
        let prepared = prepare_materialized_messages(&request.materialize_messages)?;
        self.commit_handoff_segment_prepared(request, &prepared, None)
    }

    pub(in crate::runtime_work::store) fn commit_handoff_segment_prepared(
        &mut self,
        request: &HandoffCommitRequest,
        prepared_messages: &[PreparedMaterializedMessage],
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
            .map(serde_json::to_vec)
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

        if let Some(account_scope) = request.sync_account_scope.as_deref() {
            portable_sync_feed::register_handoff_lineage_segment(
                &tx,
                &request.task_id,
                &request.new_segment_id,
                account_scope,
                &request.new_runtime,
                request.new_provider_instance_id.as_deref(),
                &request.first_turn_id,
            )?;
        }

        let committed = query_active_segment(&tx, &request.task_id)?
            .ok_or_else(|| io::Error::other("Committed handoff segment missing"))?;
        let handoff_count = u64::try_from(next_seq).unwrap_or(0);
        if let Some(patch) = request.task_metadata_patch.as_ref() {
            let existing_bytes: Option<Vec<u8>> = tx
                .query_row(
                    "SELECT metadata FROM runtime_work_tasks WHERE task_id = ?1",
                    [&request.task_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(io::Error::other)?;
            let Some(existing_bytes) = existing_bytes else {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "Runtime task row missing during atomic handoff commit",
                ));
            };
            let mut persisted: super::PersistedRuntimeTask =
                serde_json::from_slice(&existing_bytes)?;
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
            persisted.runtime = patch.runtime.clone();
            persisted.thread_id = None;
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
        segment_id: &str,
        new_launch_token: &str,
        new_first_turn_id: &str,
        new_source_client_message_id: Option<&str>,
    ) -> io::Result<bool> {
        let (updated, _) = self.prepare_handoff_segment_for_retry_with_gen(
            task_id,
            segment_id,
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
        segment_id: &str,
        new_launch_token: &str,
        new_first_turn_id: &str,
        new_source_client_message_id: Option<&str>,
        mut expected_generation: Option<&mut u64>,
    ) -> io::Result<(bool, Option<String>)> {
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
            return Ok((false, None));
        };
        let persisted = serde_json::from_slice::<super::PersistedRuntimeTask>(&bytes)
            .map_err(io::Error::other)?;
        if persisted.archived
            || persisted
                .interaction_status
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
        {
            return Ok((false, None));
        }
        let existing_row: Option<(Option<Vec<u8>>, Option<String>)> = tx
            .query_row(
                "SELECT handoff_meta, first_turn_id FROM runtime_work_handoff_segments
                 WHERE task_id = ?1 AND segment_id = ?2",
                params![task_id, segment_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(io::Error::other)?;
        let (existing_meta_bytes, prev_first_turn_id) = match existing_row {
            Some((meta, turn)) => (meta, turn),
            None => (None, None),
        };
        let next_meta_bytes = if let Some(retry_msg_id) = new_source_client_message_id {
            let mut meta = existing_meta_bytes
                .as_deref()
                .and_then(|b| serde_json::from_slice::<Value>(b).ok())
                .filter(Value::is_object)
                .unwrap_or_else(|| serde_json::json!({}));
            if let Some(obj) = meta.as_object_mut() {
                let attempt = obj
                    .get("retryAttempt")
                    .map_or(Some(0), Value::as_u64)
                    .and_then(|n| n.checked_add(1))
                    .ok_or_else(|| io::Error::other("Invalid handoff attempt"))?;
                obj.insert("retryAttempt".to_owned(), Value::from(attempt));
                obj.insert(
                    "retryClientMessageId".to_owned(),
                    Value::String(retry_msg_id.to_owned()),
                );
            }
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
                if has_visible_turn {
                    super::visible_transcript::retire_turn(&tx, task_id, old_turn)?;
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
        Ok((updated == 1, retired_turn_id))
    }
}

#[path = "handoff_segments_lifecycle.rs"]
mod lifecycle;

#[cfg(test)]
#[path = "handoff_segments_tests.rs"]
mod tests;
