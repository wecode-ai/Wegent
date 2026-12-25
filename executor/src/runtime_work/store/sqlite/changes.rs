// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(in crate::runtime_work::store) struct DatabaseChanges {
    pub(in crate::runtime_work::store) generation: u64,
    pub(in crate::runtime_work::store) collection: Option<PersistedRuntimeWorkIndex>,
    pub(in crate::runtime_work::store) tasks: Vec<(String, TaskRowChange)>,
    pub(in crate::runtime_work::store) native_visibility: Vec<(String, Option<String>)>,
}

pub(in crate::runtime_work::store) enum TaskRowChange {
    Deleted,
    Full(PersistedRuntimeTask),
    Delta {
        metadata: PersistedRuntimeTask,
        has_messages: bool,
        clear_messages: bool,
        truncate_to: Option<usize>,
        appended: Vec<Value>,
        presentations: Vec<(usize, Value)>,
    },
}

#[derive(Default)]
struct TurnChanges {
    clear_messages: bool,
    revision_source: Option<String>,
    revised_prompts: BTreeSet<usize>,
    truncate_to: Option<usize>,
    messages: BTreeSet<usize>,
    presentations: BTreeSet<usize>,
}

type TaskPlans = BTreeMap<String, Option<TurnChanges>>;

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn read_changes(
        &self,
        generation: u64,
        index: &RuntimeWorkIndex,
    ) -> io::Result<Option<DatabaseChanges>> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(io::Error::other)?;
        let current: u64 = tx
            .query_row(
                "SELECT generation FROM runtime_work_import WHERE version = ?1",
                [INDEX_VERSION],
                |row| row.get(0),
            )
            .map_err(io::Error::other)?;
        if current == generation {
            return Ok(None);
        }
        if current < generation {
            return Err(io::Error::other(
                "Runtime work SQLite generation moved backward during execution",
            ));
        }
        let (plans, metadata_changed) = collect_plans(&tx, generation)?;
        let collection = if metadata_changed {
            let bytes: Vec<u8> = tx
                .query_row(
                    "SELECT collection_metadata FROM runtime_work_import WHERE version = ?1",
                    [INDEX_VERSION],
                    |row| row.get(0),
                )
                .map_err(io::Error::other)?;
            Some(serde_json::from_slice(&bytes)?)
        } else {
            None
        };
        let native_visibility = native_restore::catalog_changes(&tx, plans.keys().cloned())?;
        let tasks = plans
            .into_iter()
            .map(|(id, plan)| {
                let read = match (plan, index.tasks.get(&id)) {
                    (Some(plan), Some(previous)) => plan.read(&tx, &id, previous),
                    _ => read_task_row(&tx, &id)
                        .map(|row| row.map_or(TaskRowChange::Deleted, TaskRowChange::Full)),
                };
                let change = match read {
                    Ok(change) => change,
                    // Match startup isolation. Evict only the unsafe cached task,
                    // leaving its SQLite row intact for a later repair.
                    Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                        eprintln!("[runtime-work-store] Isolating invalid task {id}: {error}");
                        TaskRowChange::Deleted
                    }
                    Err(error) => return Err(error),
                };
                Ok((id, change))
            })
            .collect::<io::Result<Vec<_>>>()?;
        tx.commit().map_err(io::Error::other)?;
        Ok(Some(DatabaseChanges {
            generation: current,
            collection,
            tasks,
            native_visibility,
        }))
    }
}

fn collect_plans(db: &Connection, generation: u64) -> io::Result<(TaskPlans, bool)> {
    let mut plans = TaskPlans::new();
    let mut metadata_changed = false;
    let mut query = db.prepare_cached(
        "SELECT c.task_ids, c.metadata_changed, t.clear_messages, t.message_ordinal, t.presentation_ordinal,
                r.source_turn_id
         FROM runtime_work_changes c
         LEFT JOIN runtime_work_turn_changes t ON t.generation = c.generation
         LEFT JOIN runtime_work_turn_revisions r ON r.generation = c.generation
         WHERE c.generation > ?1 ORDER BY c.generation",
    ).map_err(io::Error::other)?;
    let mut rows = query.query([generation]).map_err(io::Error::other)?;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let (bytes, collection, clear): (Vec<u8>, bool, Option<bool>) = (
            row.get(0).map_err(io::Error::other)?,
            row.get(1).map_err(io::Error::other)?,
            row.get(2).map_err(io::Error::other)?,
        );
        metadata_changed |= collection;
        let mut ids: Vec<String> = serde_json::from_slice(&bytes)?;
        if let Some(clear) = clear.filter(|_| ids.len() == 1) {
            let id = ids.pop().expect("single task delta");
            if let Some(plan) = plans
                .entry(id.clone())
                .or_insert_with(|| Some(TurnChanges::default()))
            {
                let source: Option<String> = row.get(5).map_err(io::Error::other)?;
                if let Some(turn) = source.as_deref() {
                    if let Some(ordinal) = revision_presentation(db, &id, turn)? {
                        plan.presentations.insert(ordinal);
                        plan.revised_prompts.insert(ordinal);
                    }
                }
                plan.record(
                    clear,
                    row.get(3).map_err(io::Error::other)?,
                    row.get(4).map_err(io::Error::other)?,
                    source,
                );
            }
        } else {
            // Older writers and explicit transcript revisions only record the task ID.
            for id in ids {
                plans.insert(id, None);
            }
        }
    }
    Ok((plans, metadata_changed))
}

impl TurnChanges {
    fn record(
        &mut self,
        clear: bool,
        message: Option<usize>,
        presentation: Option<usize>,
        replacement: Option<String>,
    ) {
        if clear {
            self.clear_messages = true;
            self.messages.clear();
            self.revision_source = None;
        }
        if let Some(source) = replacement {
            self.revision_source.get_or_insert(source);
            self.messages
                .extend(message.and_then(|ordinal| ordinal.checked_sub(1)));
        }
        self.messages.extend(message);
        self.presentations.extend(presentation);
    }

    // A replacement retires the old turn, so its visible start can precede
    // the cached tail. Include pending appends and skip intermediate edits
    // which a lagging peer has never seen.
    fn prepare_revision(
        &mut self,
        db: &Connection,
        id: &str,
        metadata: &PersistedRuntimeTask,
    ) -> io::Result<()> {
        let Some(source) = self
            .revision_source
            .as_deref()
            .filter(|_| metadata.handoff_count > 0)
        else {
            return Ok(());
        };
        let original: usize = db
            .query_row(
                "SELECT ordinal FROM runtime_work_messages
            WHERE task_id=?1 AND turn_id=?2 ORDER BY ordinal LIMIT 1",
                params![id, source],
                |row| row.get(0),
            )
            .map_err(io::Error::other)?;
        let floor = self
            .messages
            .first()
            .copied()
            .map_or(original, |first| first.min(original));
        let frozen = handoff_segments::frozen_end_and_count_in_tx(db, id)?.map_or(0, |(_, n)| n);
        let mut query = db
            .prepare_cached(
                "SELECT position,ordinal FROM runtime_work_visible_messages
            WHERE task_id=?1 AND ordinal>=?2 ORDER BY ordinal",
            )
            .map_err(io::Error::other)?;
        let rows = query
            .query_map(params![id, floor], |row| {
                Ok((row.get::<_, usize>(0)?, row.get::<_, usize>(1)?))
            })
            .map_err(io::Error::other)?;
        self.messages.clear();
        for row in rows {
            let (position, ordinal) = row.map_err(io::Error::other)?;
            if position < frozen {
                return Err(io::Error::other("Revision overlaps frozen history"));
            }
            self.truncate_to.get_or_insert(position - frozen);
            self.messages.insert(ordinal);
        }
        if self.truncate_to.is_none() {
            return Err(io::Error::other("Missing visible revision"));
        }
        Ok(())
    }

    fn fits(
        &self,
        db: &Connection,
        id: &str,
        previous: &RuntimeTaskLink,
        metadata: &PersistedRuntimeTask,
    ) -> io::Result<bool> {
        let mut presentation_len = field_len(previous, "userMessagePresentations");
        let start = if self.clear_messages {
            0
        } else {
            field_len(previous, "messages")
        };
        if let Some(keep) = self.truncate_to {
            if keep > start {
                return Ok(false);
            }
        } else if !self.messages.is_empty()
            && (metadata.runtime != "codex" || metadata.handoff_count == 0)
        {
            if metadata.handoff_count > 0 {
                let count = handoff_segments::frozen_end_and_count_in_tx(db, id)?
                    .map_or(0, |(_, count)| count);
                // Peers retain only the visible active suffix. A failed launch
                // or a revision can leave gaps in the physical ordinals.
                let mut query = db
                    .prepare_cached(
                        "SELECT ordinal FROM runtime_work_visible_messages
                     WHERE task_id=?1 AND position>=?2 ORDER BY position",
                    )
                    .map_err(io::Error::other)?;
                let mut tail = query
                    .query_map(params![id, count + start], |row| row.get::<_, usize>(0))
                    .map_err(io::Error::other)?;
                for expected in &self.messages {
                    if tail.next().transpose().map_err(io::Error::other)? != Some(*expected) {
                        return Ok(false);
                    }
                }
                if tail.next().transpose().map_err(io::Error::other)?.is_some() {
                    return Ok(false);
                }
            } else if !self
                .messages
                .iter()
                .copied()
                .eq(start..start + self.messages.len())
            {
                return Ok(false);
            }
        }
        Ok(self.presentations.iter().copied().all(|index| {
            if index == presentation_len {
                presentation_len += 1;
                true
            } else {
                index < presentation_len
            }
        }))
    }

    fn read(
        mut self,
        db: &Connection,
        id: &str,
        previous: &RuntimeTaskLink,
    ) -> io::Result<TaskRowChange> {
        let Some((metadata, has_messages)) = read_task_metadata(db, id)? else {
            return Ok(TaskRowChange::Deleted);
        };
        self.prepare_revision(db, id, &metadata)?;
        if !self.fits(db, id, previous, &metadata)? {
            return read_task_row(db, id)
                .map(|row| row.map_or(TaskRowChange::Deleted, TaskRowChange::Full));
        }
        // Codex shadow rows belong to the portable feed. The native reader
        // never consumes them, including after a handoff.
        let messages = if metadata.runtime == "codex" && metadata.handoff_count > 0 {
            Vec::new()
        } else {
            read_turn_rows(
                db,
                id,
                &self.messages,
                "SELECT ordinal,payload FROM runtime_work_messages WHERE task_id = ?1 AND ordinal IN (SELECT value FROM json_each(?2)) ORDER BY ordinal",
            )?
        };
        let mut presentations = read_turn_rows(
            db,
            id,
            &self.presentations,
            "SELECT ordinal,payload FROM runtime_work_presentations WHERE task_id = ?1 AND ordinal IN (SELECT value FROM json_each(?2)) ORDER BY ordinal",
        )?;
        if legacy_revision_tip(&metadata).is_some() {
            for (ordinal, row) in &mut presentations {
                if self.revised_prompts.contains(ordinal) {
                    mark_revised(row)?;
                }
            }
        }
        Ok(TaskRowChange::Delta {
            metadata,
            has_messages,
            clear_messages: self.clear_messages,
            truncate_to: self.truncate_to,
            appended: messages.into_iter().map(|(_, value)| value).collect(),
            presentations,
        })
    }
}

fn field_len(task: &RuntimeTaskLink, field: &str) -> usize {
    task.runtime_handle[field].as_array().map_or(0, Vec::len)
}

fn read_turn_rows(
    db: &Connection,
    id: &str,
    ordinals: &BTreeSet<usize>,
    sql: &str,
) -> io::Result<Vec<(usize, Value)>> {
    if ordinals.is_empty() {
        return Ok(Vec::new());
    }
    let mut query = db.prepare_cached(sql).map_err(io::Error::other)?;
    let mut rows = query
        .query(params![id, serde_json::to_string(ordinals)?])
        .map_err(io::Error::other)?;
    let mut result = Vec::with_capacity(ordinals.len());
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let payload: Vec<u8> = row.get(1).map_err(io::Error::other)?;
        result.push((
            row.get(0).map_err(io::Error::other)?,
            serde_json::from_slice(&payload)?,
        ));
    }
    if result.len() != ordinals.len() {
        return Err(io::Error::other("Incomplete runtime work delta"));
    }
    Ok(result)
}
