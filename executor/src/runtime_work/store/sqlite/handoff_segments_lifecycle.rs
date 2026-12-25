// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Settle the segment in the same transaction as executorSession and the assistant reply.
pub(in crate::runtime_work::store::sqlite) fn commit_claude_session(
    tx: &rusqlite::Transaction<'_>,
    task: &str,
    turn: &str,
    binding: ClaudeHandoffCommit<'_>,
) -> io::Result<()> {
    let changed = tx
        .execute(
            "UPDATE runtime_work_handoff_segments SET execution_state='completed',
             native_session_id=?5, retry_input=NULL
         WHERE task_id=?1 AND segment_id=?2 AND first_turn_id=?3 AND launch_token=?4
           AND runtime='claude_code' AND execution_state IN ('pending_launch','running')
           AND (native_session_id IS NULL OR native_session_id=?5)",
            params![task, binding.segment, turn, binding.token, binding.session],
        )
        .map_err(io::Error::other)?;
    if changed != 1 {
        return Err(io::Error::other("Claude handoff was superseded"));
    }
    if let Some(scope) = TaskDatabase::enrollment_on(tx, task)? {
        portable_sync_feed::bind_handoff_in_tx(
            tx,
            task,
            binding.segment,
            &scope,
            turn,
            binding.session,
        )?;
    }
    Ok(())
}

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn bind_handoff_segment_native_session_fenced(
        &self,
        task_id: &str,
        segment_id: &str,
        native_session_id: &str,
        expected_launch_token: Option<&str>,
    ) -> io::Result<bool> {
        let updated = self
            .connection
            .execute(
                "UPDATE runtime_work_handoff_segments
                 SET native_session_id = ?3, retry_input = NULL
                 WHERE task_id = ?1 AND segment_id = ?2
                   AND (native_session_id IS NULL OR native_session_id = ?3)
                   AND (?4 IS NULL OR launch_token = ?4)",
                params![
                    task_id,
                    segment_id,
                    native_session_id,
                    expected_launch_token
                ],
            )
            .map_err(io::Error::other)?;
        Ok(updated == 1)
    }

    #[cfg(test)]
    pub(in crate::runtime_work::store) fn finish_handoff_segment_first_turn(
        &self,
        task_id: &str,
        segment_id: &str,
        state: HandoffExecutionState,
        native_session_id: Option<&str>,
    ) -> io::Result<bool> {
        self.finish_handoff_segment_first_turn_fenced(
            task_id,
            segment_id,
            state,
            native_session_id,
            None,
        )
    }

    pub(in crate::runtime_work::store) fn finish_handoff_segment_first_turn_fenced(
        &self,
        task_id: &str,
        segment_id: &str,
        state: HandoffExecutionState,
        native_session_id: Option<&str>,
        expected_launch_token: Option<&str>,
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
                   AND (?5 IS NULL OR launch_token = ?5)",
                params![
                    task_id,
                    segment_id,
                    state.as_str(),
                    native_session_id,
                    expected_launch_token,
                ],
            )
            .map_err(io::Error::other)?;
        Ok(updated == 1)
    }

    /// Returns up to `limit` unfinished handoff segments from previous executor instances
    /// (not matching `current_boot_id` or an active local task) without transitioning them
    /// out of the unfinished partial index yet, so callers can repair `runtime_work_tasks`
    /// metadata before clearing them from recovery discovery. Uses keyset pagination over
    /// the partial index so callers only observe `< limit` when the index is exhausted.
    pub(in crate::runtime_work::store) fn stale_unfinished_handoff_segments(
        &self,
        current_boot_id: &str,
        active_task_ids: &std::collections::HashSet<String>,
        limit: usize,
        mut cursor: Option<(String, String, i64)>,
    ) -> io::Result<Vec<HandoffSegmentRecord>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let boot_prefix = format!("{current_boot_id}:");
        let page_size = limit.max(64) as i64;
        let mut stmt = self
            .connection
            .prepare_cached(&format!(
                "SELECT {SELECT_COLUMNS} FROM runtime_work_handoff_segments
                 INDEXED BY {UNFINISHED_INDEX}
                 WHERE execution_state IN ('pending_launch', 'running')
                   AND (execution_state, task_id, segment_seq) > (?1, ?2, ?3)
                 ORDER BY execution_state, task_id, segment_seq
                 LIMIT ?4"
            ))
            .map_err(io::Error::other)?;

        let mut out = Vec::new();
        while out.len() < limit {
            let (cur_state, cur_task, cur_seq) = match &cursor {
                Some((s, t, seq)) => (s.as_str(), t.as_str(), *seq),
                None => ("", "", -1),
            };
            let rows = stmt
                .query_map(
                    params![cur_state, cur_task, cur_seq, page_size],
                    read_raw_segment_row,
                )
                .map_err(io::Error::other)?;
            let mut raw_count = 0i64;
            let mut last_key: Option<(String, String, i64)> = None;
            for row in rows {
                let record = row.map_err(io::Error::other)?.into_record_tolerant();
                raw_count += 1;
                last_key = Some((
                    record.execution_state.as_str().to_owned(),
                    record.task_id.clone(),
                    record.segment_seq,
                ));
                if active_task_ids.contains(&record.task_id) {
                    continue;
                }
                if record
                    .launch_token
                    .as_deref()
                    .is_some_and(|token| token.starts_with(&boot_prefix))
                {
                    continue;
                }
                out.push(record);
                if out.len() >= limit {
                    break;
                }
            }
            if raw_count < page_size || last_key.is_none() {
                break;
            }
            cursor = last_key;
        }
        Ok(out)
    }

    pub(in crate::runtime_work::store) fn mark_single_handoff_segment_recovery_required(
        &mut self,
        task_id: &str,
        segment_id: &str,
        token: &str,
    ) -> io::Result<bool> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let unbound: Option<bool> = tx
            .query_row(
            "UPDATE runtime_work_handoff_segments
             SET execution_state=CASE WHEN native_session_id IS NULL THEN 'recovery_required' ELSE 'completed' END
             WHERE task_id=?1 AND segment_id=?2 AND launch_token=?3 AND ended_at IS NULL
               AND execution_state IN ('pending_launch','running')
             RETURNING native_session_id IS NULL",
            params![task_id, segment_id, token],
                |row| row.get(0),
            )
            .optional()
            .map_err(io::Error::other)?;
        let Some(unbound) = unbound else {
            return Ok(false);
        };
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
            if task.thread_id.take().is_some() || session.is_some() {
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
                record_change(&tx, generation, &[task_id], false)?;
                record_turn_change(&tx, generation, None, None, false)?;
            }
        }
        tx.commit().map_err(io::Error::other)?;
        Ok(true)
    }

    /// Marks unfinished handoff segments from previous executor instances (or without
    /// a matching live handle) as `recovery_required` (or `completed` if already bound).
    /// Never touches segments whose `launch_token` belongs to `current_boot_id` or whose
    /// task is active in memory.
    #[cfg(test)]
    pub(in crate::runtime_work::store) fn mark_stale_handoff_segments_recovery_required(
        &mut self,
        current_boot_id: &str,
        active_task_ids: &std::collections::HashSet<String>,
        limit: usize,
    ) -> io::Result<Vec<HandoffSegmentRecord>> {
        let stale =
            self.stale_unfinished_handoff_segments(current_boot_id, active_task_ids, limit, None)?;
        if stale.is_empty() {
            return Ok(Vec::new());
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let mut marked = Vec::with_capacity(stale.len());
        for mut segment in stale {
            let next_state = if segment.native_session_id.is_some() {
                HandoffExecutionState::Completed
            } else {
                HandoffExecutionState::RecoveryRequired
            };
            let updated = tx
                .execute(
                    "UPDATE runtime_work_handoff_segments
                     SET execution_state = ?3
                     WHERE task_id = ?1 AND segment_id = ?2 AND launch_token IS ?4 AND ended_at IS NULL
                       AND execution_state IN ('pending_launch', 'running')",
                    params![segment.task_id, segment.segment_id, next_state.as_str(),segment.launch_token],
                )
                .map_err(io::Error::other)?;
            if updated == 1 {
                segment.execution_state = next_state;
                marked.push(segment);
            }
        }
        tx.commit().map_err(io::Error::other)?;
        Ok(marked)
    }
}
