// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Only the active launch can consume retry input and bind its portable identity.
/// Shell providers include this write in the transaction that persists the reply.
pub(in crate::runtime_work::store::sqlite) fn commit_handoff_session_in_tx(
    tx: &rusqlite::Transaction<'_>,
    task: &str,
    binding: HandoffSessionCommit<'_>,
) -> io::Result<Option<String>> {
    // Codex event routing replaces subtask_id with the native turn ID. The launch
    // token identifies the original request even when the notification arrives first.
    let turn: Option<String> = tx
        .query_row(
            "UPDATE runtime_work_handoff_segments SET execution_state='completed',
                 native_session_id=?4, retry_input=NULL
             WHERE task_id=?1 AND segment_id=?2 AND launch_token=?3 AND runtime=?5
               AND ended_at IS NULL AND execution_state IN ('pending_launch','running')
               AND (native_session_id IS NULL OR native_session_id=?4)
             RETURNING first_turn_id",
            params![
                task,
                binding.segment,
                binding.token,
                binding.session,
                binding.runtime
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(io::Error::other)?;
    let Some(turn) = turn else {
        return Ok(None);
    };
    if let Some(scope) = TaskDatabase::enrollment_on(tx, task)? {
        // A policy rejection retires sync in this transaction. A storage error
        // rolls back the whole attempt, including the local session binding.
        portable_sync_feed::bind_handoff_in_tx(
            tx,
            task,
            binding.segment,
            &scope,
            &turn,
            binding.portable_session,
        )?;
    }
    Ok(Some(turn))
}

/// An edit forks Claude's native session. Move the visible boundary only when
/// editing the segment's first turn. The original launch and retry receipts
/// remain immutable, and the revision ledger retains the superseded turn.
pub(in crate::runtime_work::store::sqlite) fn revise_claude_session_in_tx(
    tx: &Connection,
    task: &PersistedRuntimeTask,
    source_session: &str,
    source_turn: &str,
    turn: &str,
    generation: u64,
    client: Option<&str>,
) -> io::Result<()> {
    let session = task.runtime_handle["executorSession"]["sessionId"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing Claude revision session"))?;
    let changed = tx
        .execute(
            "UPDATE runtime_work_handoff_segments
         SET native_session_id=?4,
             first_turn_id=CASE WHEN first_turn_id=?5 THEN ?6 ELSE first_turn_id END,
             handoff_meta=CAST(CASE WHEN first_turn_id=?5
                 THEN json_set(COALESCE(CAST(handoff_meta AS TEXT),'{}'),
                      '$.shellRevisionGeneration',?7,'$.shellRevisionClientMessageId',?8)
                 ELSE json_set(COALESCE(CAST(handoff_meta AS TEXT),'{}'),
                      '$.shellRevisionGeneration',?7)
             END AS BLOB)
         WHERE task_id=?1 AND segment_id=?2 AND native_session_id=?3
           AND runtime='claude_code' AND ended_at IS NULL AND execution_state='completed'
           AND json_type(COALESCE(CAST(handoff_meta AS TEXT),'{}'))='object'",
            params![
                task.local_task_id,
                task.active_segment_id,
                source_session,
                session,
                source_turn,
                turn,
                generation,
                client,
            ],
        )
        .map_err(io::Error::other)?;
    if changed != 1 {
        return Err(io::Error::other(
            "Claude revision does not match the active handoff",
        ));
    }
    Ok(())
}

// Legacy editors journal a completed replacement and its task binding in one
// transaction. Only their segment projection is missing. After the read snapshot
// closes, re-read under the writer lock so a racing edit or handoff always wins.
pub(in crate::runtime_work::store::sqlite) fn recover_legacy_edits(
    db: &Connection,
    candidates: &BTreeSet<String>,
) -> io::Result<BTreeSet<String>> {
    let mut isolated = BTreeSet::new();
    if candidates.is_empty() {
        return Ok(isolated);
    }
    let mut tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(io::Error::other)?;
    let metadata_query = TaskMetadataQuery::new(&tx)?;
    for id in candidates {
        let mut row = tx.savepoint().map_err(io::Error::other)?;
        if let Err(error) = recover_legacy_edit(&row, &metadata_query, id) {
            row.rollback().map_err(io::Error::other)?;
            eprintln!("[runtime-work-store] Isolating invalid Claude revision for {id}: {error}");
            isolated.insert(id.clone());
        }
        row.commit().map_err(io::Error::other)?;
    }
    tx.commit().map_err(io::Error::other)?;
    Ok(isolated)
}

fn invalid_fork() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Inconsistent legacy Claude revision",
    )
}

fn recover_legacy_edit(
    tx: &Connection,
    metadata_query: &TaskMetadataQuery,
    id: &str,
) -> io::Result<()> {
    let mut pending = BTreeSet::new();
    let Some((task, _)) = read_index_metadata(tx, metadata_query, id, &mut pending)? else {
        return Ok(());
    };
    if pending.is_empty() {
        return Ok(());
    }
    let active = query_active_segment(tx, id)?.ok_or_else(invalid_fork)?;
    let tip = legacy_revision_tip(&task).ok_or_else(invalid_fork)?;
    let session = &task.runtime_handle["executorSession"];
    if session["runtimeTaskId"] != id
        || session["agent"] != "ClaudeCode"
        || session["sessionId"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
    {
        return Err(invalid_fork());
    }
    let source_session = active
        .native_session_id
        .as_deref()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(invalid_fork)?;
    let first = active.first_turn_id.as_deref().ok_or_else(invalid_fork)?;
    let latest = session["lastUserInput"]["turnId"]
        .as_str()
        .ok_or_else(invalid_fork)?;
    let (generation, source, moved) = legacy_revision_receipt(tx, &active, tip, latest)?;
    if let Some(previous) = active
        .handoff_meta
        .as_ref()
        .and_then(|meta| meta.get("shellRevisionGeneration"))
    {
        if previous.as_u64().is_none_or(|old| generation <= old) {
            return Err(invalid_fork());
        }
    }
    if let Some(ordinal) = moved {
        let (turn, client) = visible_edited_boundary(tx, id, ordinal, generation)?;
        revise_claude_session_in_tx(
            tx,
            &task,
            source_session,
            first,
            &turn,
            generation,
            Some(&client),
        )
    } else {
        revise_claude_session_in_tx(tx, &task, source_session, &source, tip, generation, None)
    }
}

// A replacement appends exactly the user and reply after the completed source.
// The session may have gone on to answer a later prompt on the same segment.
fn legacy_revision_receipt(
    tx: &Connection,
    active: &HandoffSegmentRecord,
    tip: &str,
    latest: &str,
) -> io::Result<(u64, String, Option<i64>)> {
    tx.query_row(
        "SELECT r.generation, r.source_turn_id, original.message_ordinal
         FROM runtime_work_turn_revisions r
         CROSS JOIN runtime_work_portable_turns src ON src.task_id=r.task_id AND src.turn_id=r.source_turn_id
         CROSS JOIN runtime_work_portable_turns dst ON dst.task_id=r.task_id AND dst.turn_id=r.replacement_turn_id
         CROSS JOIN runtime_work_visible_messages v ON v.task_id=r.task_id AND v.ordinal=dst.message_ordinal
         CROSS JOIN runtime_work_portable_turns latest ON latest.task_id=r.task_id AND latest.turn_id=?5
         LEFT JOIN runtime_work_turn_revisions boundary ON boundary.task_id=r.task_id AND boundary.source_turn_id=?4
         LEFT JOIN runtime_work_portable_turns original ON original.task_id=r.task_id AND original.turn_id=boundary.source_turn_id
         WHERE r.task_id=?1 AND r.replacement_turn_id=?2 AND src.message_ordinal>=?3
           AND r.generation <= (SELECT generation FROM runtime_work_import WHERE version=?6)
           AND src.status='completed' AND dst.status='completed' AND dst.message_ordinal=src.message_ordinal+2
           AND latest.status='completed' AND latest.message_ordinal>=dst.message_ordinal
           AND (boundary.source_turn_id IS NULL OR (boundary.generation<=r.generation
               AND original.status='completed' AND original.message_ordinal BETWEEN ?3 AND src.message_ordinal))",
        params![active.task_id, tip, active.start_ordinal, active.first_turn_id, latest, INDEX_VERSION],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional().map_err(io::Error::other)?.ok_or_else(invalid_fork)
}

// Each edit can only replace the physical tail. Its surviving user row is
// therefore the first visible ordinal after the old reply, even after many
// edits to the first turn followed by edits to a different turn.
fn visible_edited_boundary(
    tx: &Connection,
    id: &str,
    ordinal: i64,
    generation: u64,
) -> io::Result<(String, String)> {
    tx.query_row(
        "SELECT m.turn_id, json_extract(CAST(m.payload AS TEXT),'$.clientUserMessageId')
         FROM runtime_work_messages m
         CROSS JOIN runtime_work_turn_revisions r ON r.task_id=m.task_id AND r.replacement_turn_id=m.turn_id
         CROSS JOIN runtime_work_portable_turns p ON p.task_id=m.task_id AND p.turn_id=m.turn_id
         WHERE m.task_id=?1 AND m.ordinal=(
             SELECT ordinal FROM runtime_work_visible_messages
             WHERE task_id=?1 AND ordinal>?2 ORDER BY ordinal LIMIT 1)
           AND p.status='completed' AND p.message_ordinal=m.ordinal+1 AND r.generation<=?3
           AND json_extract(CAST(m.payload AS TEXT),'$.turnId')=m.turn_id
           AND json_extract(CAST(m.payload AS TEXT),'$.role')='user'",
        params![id, ordinal, generation],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(io::Error::other)?.filter(|(_,client): &(String,String)| !client.trim().is_empty()).ok_or_else(invalid_fork)
}

const PENDING_FIELDS: &str = "task_id,segment_id,segment_seq,launch_token,execution_state";

fn read_pending(row: &rusqlite::Row<'_>) -> rusqlite::Result<UnfinishedHandoff> {
    Ok(UnfinishedHandoff {
        task_id: row.get(0)?,
        segment_id: row.get(1)?,
        segment_seq: row.get(2)?,
        launch_token: row.get(3)?,
        execution_state: row.get(4)?,
    })
}

// Pin the leading index key for each seek. A tuple range across the IN list
// would make SQLite re-scan all earlier tasks on each page.
pub(super) static UNFINISHED_PAGE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "SELECT {PENDING_FIELDS} FROM runtime_work_handoff_segments
             INDEXED BY {UNFINISHED_INDEX}
             WHERE execution_state IN ('pending_launch', 'running')
               AND execution_state = ?1 AND (task_id, segment_seq) > (?2, ?3)
             ORDER BY task_id, segment_seq LIMIT ?4"
    )
});

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn matches_codex_route(
        &self,
        task: &str,
        segment: &str,
        token: &str,
        thread: &str,
    ) -> io::Result<bool> {
        self.connection
            .prepare_cached(
                "SELECT 1 FROM runtime_work_handoff_segments
                 WHERE task_id=?1 AND segment_id=?2 AND launch_token=?3 AND runtime='codex'
                   AND ended_at IS NULL AND (execution_state IN ('pending_launch','running')
                       OR (execution_state='completed' AND native_session_id=?4))",
            )
            .and_then(|mut stmt| stmt.exists(params![task, segment, token, thread]))
            .map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn commit_codex_handoff_session(
        &mut self,
        task: &str,
        segment: &str,
        token: &str,
        thread: &str,
    ) -> io::Result<bool> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let binding = HandoffSessionCommit {
            segment,
            token,
            session: thread,
            runtime: "codex",
            portable_session: thread,
        };
        let changed = commit_handoff_session_in_tx(&tx, task, binding)?.is_some();
        if !changed {
            // Native notifications and the RPC receipt can settle the same Codex turn.
            let replay: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM runtime_work_handoff_segments
                     WHERE task_id=?1 AND segment_id=?2 AND launch_token=?3 AND runtime='codex'
                       AND ended_at IS NULL AND execution_state='completed' AND native_session_id=?4)",
                    params![task, segment, token, thread],
                    |row| row.get(0),
                )
                .map_err(io::Error::other)?;
            if !replay {
                return Err(io::Error::other("Handoff was superseded"));
            }
        }
        tx.commit().map_err(io::Error::other)?;
        Ok(changed)
    }

    #[cfg(test)]
    pub(in crate::runtime_work::store) fn finish_handoff_segment_first_turn(
        &self,
        task_id: &str,
        segment_id: &str,
        state: HandoffExecutionState,
        native_session_id: Option<&str>,
    ) -> io::Result<bool> {
        if !matches!(
            state,
            HandoffExecutionState::Completed | HandoffExecutionState::Failed
        ) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "finish_handoff_segment_first_turn requires completed or failed state",
            ));
        }
        let updated = self
            .connection
            .execute(
                "UPDATE runtime_work_handoff_segments
                 SET execution_state = ?3,
                     retry_input = CASE WHEN ?3 = 'completed' OR ?4 IS NOT NULL THEN NULL ELSE retry_input END,
                     native_session_id = COALESCE(native_session_id, ?4)
                 WHERE task_id = ?1 AND segment_id = ?2
                   AND execution_state IN ('pending_launch', 'running')
                   AND ended_at IS NULL",
                params![
                    task_id,
                    segment_id,
                    state.as_str(),
                    native_session_id,
                ],
            )
            .map_err(io::Error::other)?;
        Ok(updated == 1)
    }

    // Limit the number scanned, including active and live peer launches. Let
    // the caller release the shared database lock before checking file leases.
    pub(in crate::runtime_work::store) fn unfinished_handoff_page(
        &self,
        limit: usize,
        cursor: Option<(String, String, i64)>,
    ) -> io::Result<Vec<UnfinishedHandoff>> {
        let mut stmt = self
            .connection
            .prepare_cached(&UNFINISHED_PAGE)
            .map_err(io::Error::other)?;
        let (previous, mut task, mut seq) = cursor.unwrap_or_default();
        let mut rows = Vec::new();
        for state in ["pending_launch", "running"] {
            if state < previous.as_str() || rows.len() >= limit {
                continue;
            }
            if state != previous {
                task.clear();
                seq = -1;
            }
            let found = stmt
                .query_map(params![state, task, seq, limit - rows.len()], read_pending)
                .map_err(io::Error::other)?;
            for row in found {
                rows.push(row.map_err(io::Error::other)?);
            }
        }
        Ok(rows)
    }

    pub(in crate::runtime_work::store) fn unfinished_handoff_for_task(
        &self,
        task: &str,
    ) -> io::Result<Option<UnfinishedHandoff>> {
        static SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
            format!(
            "SELECT {PENDING_FIELDS} FROM runtime_work_handoff_segments INDEXED BY {UNFINISHED_INDEX}
             WHERE execution_state IN ('pending_launch','running') AND task_id=?1 AND ended_at IS NULL
             ORDER BY segment_seq DESC LIMIT 1")
        });
        self.connection
            .prepare_cached(&SQL)
            .and_then(|mut s| s.query_row([task], read_pending))
            .optional()
            .map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn recover_handoff_batch(
        &mut self,
        attempts: &[UnfinishedHandoff],
    ) -> io::Result<RecoveredHandoffBatch> {
        let mut tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let mut cleared_threads = Vec::new();
        let mut errors = Vec::new();
        for attempt in attempts {
            let mut row = tx.savepoint().map_err(io::Error::other)?;
            let token = attempt
                .launch_token
                .as_deref()
                .ok_or_else(|| io::Error::other("Missing handoff token"))?;
            match Self::settle_in_tx(
                &row,
                &attempt.task_id,
                &attempt.segment_id,
                token,
                HandoffExecutionState::RecoveryRequired,
            ) {
                Ok(settled) => {
                    row.commit().map_err(io::Error::other)?;
                    if let Some(thread_id) = settled.cleared_thread_id {
                        cleared_threads.push((attempt.task_id.clone(), thread_id));
                    }
                }
                Err(error) => {
                    row.rollback().map_err(io::Error::other)?;
                    errors.push((attempt.task_id.clone(), error));
                }
            }
        }
        tx.commit().map_err(io::Error::other)?;
        Ok(RecoveredHandoffBatch {
            cleared_threads,
            errors,
        })
    }

    pub(in crate::runtime_work::store) fn settle_unfinished_handoff(
        &mut self,
        task_id: &str,
        segment_id: &str,
        token: &str,
        state: HandoffExecutionState,
    ) -> io::Result<SettledHandoff> {
        if !matches!(
            state,
            HandoffExecutionState::Failed | HandoffExecutionState::RecoveryRequired
        ) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid handoff failure state",
            ));
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let settled = Self::settle_in_tx(&tx, task_id, segment_id, token, state)?;
        tx.commit().map_err(io::Error::other)?;
        Ok(settled)
    }

    fn settle_in_tx(
        tx: &Connection,
        task_id: &str,
        segment_id: &str,
        token: &str,
        state: HandoffExecutionState,
    ) -> io::Result<SettledHandoff> {
        let unbound: Option<bool> = tx
            .query_row(
                "UPDATE runtime_work_handoff_segments
             SET execution_state=CASE WHEN native_session_id IS NULL THEN ?4 ELSE 'completed' END
             WHERE task_id=?1 AND segment_id=?2 AND launch_token=?3 AND ended_at IS NULL
               AND execution_state IN ('pending_launch','running')
             RETURNING native_session_id IS NULL",
                params![task_id, segment_id, token, state.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(io::Error::other)?;
        let Some(unbound) = unbound else {
            return Ok(SettledHandoff::default());
        };
        let mut cleared_thread_id = None;
        if unbound {
            // Clean up only the winning attempt, in the same transaction as settlement.
            let bytes: Vec<u8> = tx
                .query_row(
                    "SELECT metadata FROM runtime_work_tasks WHERE task_id=?1",
                    [task_id],
                    |row| row.get(0),
                )
                .map_err(io::Error::other)?;
            let mut task: PersistedRuntimeTask = serde_json::from_slice(&bytes)?;
            let session = task
                .runtime_handle
                .as_object_mut()
                .and_then(|handle| handle.remove("executorSession"));
            let raw_cleared = task.thread_id.take();
            if raw_cleared.is_some() || session.is_some() {
                cleared_thread_id = raw_cleared
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned);
                task.snapshot_revision =
                    Some(next_snapshot_revision(task.snapshot_revision.as_deref()));
                tx.execute(
                    "UPDATE runtime_work_tasks SET metadata=?2 WHERE task_id=?1",
                    params![task_id, serde_json::to_vec(&task)?],
                )
                .map_err(io::Error::other)?;
                let generation = tx
                    .query_row(
                        "UPDATE runtime_work_import SET generation=generation+1
                     WHERE version=?1 RETURNING generation",
                        [INDEX_VERSION],
                        |row| row.get(0),
                    )
                    .map_err(io::Error::other)?;
                record_change(tx, generation, &[task_id], false)?;
                record_turn_change(tx, generation, None, None, false)?;
            }
        }
        Ok(SettledHandoff {
            changed: true,
            cleared_thread_id,
        })
    }
}
