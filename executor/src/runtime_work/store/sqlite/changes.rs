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
    CiRemovals(ci_waits::Removals),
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
    ci_generations: Option<Vec<u64>>,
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
        let (plans, metadata_changed) = collect_plans(&tx, generation, current, index)?;
        let mut collection = if metadata_changed {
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
        let mut legacy_edits = BTreeSet::new();
        let mut tasks = if let Some(plans) = plans {
            let metadata_query = TaskMetadataQuery::new(&tx)?;
            plans
                .into_iter()
                .map(|(id, plan)| {
                    let read = match (plan, index.tasks.get(&id)) {
                        (Some(plan), Some(previous)) => {
                            plan.read(&tx, &metadata_query, &id, previous, &mut legacy_edits)
                        }
                        _ => read_task_row(&tx, &metadata_query, &id, &mut legacy_edits)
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
                .collect::<io::Result<Vec<_>>>()?
        } else {
            recover_gap(
                &tx,
                index,
                collection.as_mut().expect("full collection"),
                &mut legacy_edits,
            )?
        };
        let native_visibility =
            native_restore::catalog_changes(&tx, tasks.iter().map(|(id, _)| id.clone()))?;
        tx.commit().map_err(io::Error::other)?;
        let isolated = handoff_segments::recover_legacy_edits(&self.connection, &legacy_edits)?;
        if !isolated.is_empty() {
            for (id, change) in &mut tasks {
                if isolated.contains(id) {
                    *change = TaskRowChange::Deleted;
                }
            }
        }
        Ok(Some(DatabaseChanges {
            generation: current,
            collection,
            tasks,
            native_visibility,
        }))
    }
}

/// Both legacy and current writers journal the affected task IDs in their
/// write transaction. An unjournaled edit, a gap or a large backlog cannot
/// establish that another connection left this task alone.
pub(super) fn unrelated_commits(
    db: &Connection,
    task: &str,
    previous: u64,
    current: u64,
) -> io::Result<bool> {
    if current <= previous || current - previous > 128 {
        return Ok(false);
    }
    let mut query = db
        .prepare_cached(
            "SELECT generation, CASE WHEN length(task_ids)<=16384 THEN task_ids END
         FROM runtime_work_changes WHERE generation>?1 AND generation<=?2 ORDER BY generation",
        )
        .map_err(io::Error::other)?;
    let mut rows = query
        .query(params![previous, current])
        .map_err(io::Error::other)?;
    let mut seen = previous;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let generation: u64 = row.get(0).map_err(io::Error::other)?;
        let Some(ids) = row.get::<_, Option<Vec<u8>>>(1).map_err(io::Error::other)? else {
            return Ok(false);
        };
        if generation != seen + 1
            || serde_json::from_slice::<Vec<String>>(&ids)?
                .iter()
                .any(|id| id == task)
        {
            return Ok(false);
        }
        seen = generation;
    }
    Ok(seen == current)
}

// A missing generation can hide additions, deletions or permission changes.
// Use the bulk startup readers in the same snapshot instead of guessing IDs.
fn recover_gap(
    db: &Connection,
    index: &RuntimeWorkIndex,
    collection: &mut PersistedRuntimeWorkIndex,
    legacy_edits: &mut BTreeSet<String>,
) -> io::Result<Vec<(String, TaskRowChange)>> {
    read_export_rows(db, collection, false, legacy_edits)?;
    ci_removals::restore(db, collection, true)?;
    let tasks = std::mem::take(&mut collection.tasks);
    let mut changes = Vec::with_capacity(tasks.len());
    for id in index.tasks.keys().filter(|id| !tasks.contains_key(*id)) {
        changes.push((id.clone(), TaskRowChange::Deleted));
    }
    changes.extend(
        tasks
            .into_iter()
            .map(|(id, task)| (id, TaskRowChange::Full(task))),
    );
    Ok(changes)
}

fn collect_plans(
    db: &Connection,
    generation: u64,
    current: u64,
    index: &RuntimeWorkIndex,
) -> io::Result<(Option<TaskPlans>, bool)> {
    let mut plans = TaskPlans::new();
    let mut revisions = Vec::new();
    let mut metadata_changed = false;
    let mut last = generation;
    let mut query = db.prepare_cached(
        "SELECT c.task_ids, c.metadata_changed, t.clear_messages, t.message_ordinal, t.presentation_ordinal,
                r.source_turn_id, c.generation
         FROM runtime_work_changes c
         LEFT JOIN runtime_work_turn_changes t ON t.generation = c.generation
         LEFT JOIN runtime_work_turn_revisions r ON r.generation = c.generation
         WHERE c.generation > ?1 ORDER BY c.generation",
    ).map_err(io::Error::other)?;
    let mut rows = query.query([generation]).map_err(io::Error::other)?;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let next = row.get::<_, u64>(6).map_err(io::Error::other)?;
        if next != last + 1 || next > current {
            return Ok((None, true));
        }
        last = next;
        let (bytes, collection, clear): (Vec<u8>, bool, Option<bool>) = (
            row.get(0).map_err(io::Error::other)?,
            row.get(1).map_err(io::Error::other)?,
            row.get(2).map_err(io::Error::other)?,
        );
        metadata_changed |= collection;
        let mut ids: Vec<String> = serde_json::from_slice(&bytes)?;
        if let Some(clear) = clear.filter(|_| ids.len() == 1) {
            let id = ids.pop().expect("single task delta");
            if let Some(plan) = plans.entry(id.clone()).or_insert_with_key(|id| {
                let ci_generations = index
                    .tasks
                    .get(id)
                    .filter(|task| {
                        task.local_task_id == *id
                            && task.runtime_handle["delegatedCiWait"].is_object()
                    })
                    .map(|_| Vec::new());
                Some(TurnChanges {
                    ci_generations,
                    ..Default::default()
                })
            }) {
                let source: Option<String> = row.get(5).map_err(io::Error::other)?;
                plan.record(
                    next,
                    collection,
                    clear,
                    row.get(3).map_err(io::Error::other)?,
                    row.get(4).map_err(io::Error::other)?,
                    source.as_deref(),
                );
                if let Some(turn) = source {
                    revisions.push((id, turn));
                }
            }
        } else {
            // Older writers and explicit transcript revisions only record the task ID.
            for id in ids {
                plans.insert(id, None);
            }
        }
    }
    if last != current {
        return Ok((None, true));
    }
    if !revisions.is_empty() {
        collect_revised_prompts(db, &revisions, &mut plans)?;
    }
    Ok((Some(plans), metadata_changed))
}

// Resolve only the journaled edits, using the first message and earliest
// client binding just like revision_presentation on the writer.
fn collect_revised_prompts(
    db: &Connection,
    revisions: &[(String, String)],
    plans: &mut TaskPlans,
) -> io::Result<()> {
    let mut query = db.prepare_cached(
        "WITH sources AS (
            SELECT m.task_id,
                   COALESCE(json_extract(CAST(COALESCE(n.preview,m.payload) AS TEXT),'$.clientUserMessageId'),
                            json_extract(CAST(COALESCE(n.preview,m.payload) AS TEXT),'$.client_user_message_id')) AS client_id
            FROM json_each(?1) edits
            LEFT JOIN runtime_work_messages m
              ON m.task_id=json_extract(edits.value,'$[0]') AND m.ordinal=(
                  SELECT ordinal FROM runtime_work_messages
                  WHERE task_id=json_extract(edits.value,'$[0]') AND turn_id=json_extract(edits.value,'$[1]')
                  ORDER BY ordinal LIMIT 1)
            LEFT JOIN runtime_work_message_navigation n ON n.task_id=m.task_id AND n.ordinal=m.ordinal
         )
         SELECT s.task_id, s.client_id, (
             SELECT ordinal FROM runtime_work_presentations
             WHERE task_id=s.task_id AND client_id=s.client_id ORDER BY ordinal LIMIT 1)
         FROM sources s",
    ).map_err(io::Error::other)?;
    let mut rows = query
        .query([serde_json::to_string(revisions)?])
        .map_err(io::Error::other)?;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        // A missing source is an error. A missing client is valid, but SQLite
        // must not silently match a numeric client to a text ID.
        let id = row
            .get_ref(0)
            .map_err(io::Error::other)?
            .as_str()
            .map_err(io::Error::other)?;
        let client = row.get_ref(1).map_err(io::Error::other)?;
        if let rusqlite::types::ValueRef::Null = client {
            continue;
        }
        client.as_str().map_err(io::Error::other)?;
        let ordinal: Option<usize> = row.get(2).map_err(io::Error::other)?;
        if let (Some(Some(plan)), Some(ordinal)) = (plans.get_mut(id), ordinal) {
            plan.presentations.insert(ordinal);
            plan.revised_prompts.insert(ordinal);
        }
    }
    Ok(())
}

impl TurnChanges {
    fn record(
        &mut self,
        generation: u64,
        collection: bool,
        clear: bool,
        message: Option<usize>,
        presentation: Option<usize>,
        replacement: Option<&str>,
    ) {
        if collection
            || clear
            || replacement.is_some()
            || message.is_some()
            || presentation.is_some()
        {
            self.ci_generations = None;
        } else if let Some(generations) = &mut self.ci_generations {
            generations.push(generation);
        }
        if clear {
            self.clear_messages = true;
            self.messages.clear();
            self.revision_source = None;
        }
        if let Some(source) = replacement {
            self.revision_source
                .get_or_insert_with(|| source.to_owned());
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
        metadata_query: &TaskMetadataQuery,
        id: &str,
        previous: &RuntimeTaskLink,
        legacy_edits: &mut BTreeSet<String>,
    ) -> io::Result<TaskRowChange> {
        if let Some(generations) = self
            .ci_generations
            .as_ref()
            .filter(|_| metadata_query.has_ci_removals)
        {
            if let Some(changes) = ci_removals::read_changes(db, previous, generations)? {
                // This fast path skips the metadata validation below.
                if previous.active_segment_id.is_some() {
                    handoff_segments::frozen_end_and_count_in_tx(db, id)?;
                }
                return Ok(TaskRowChange::CiRemovals(changes));
            }
        }
        let Some((metadata, has_messages)) =
            read_index_metadata(db, metadata_query, id, legacy_edits)?
        else {
            return Ok(TaskRowChange::Deleted);
        };
        self.prepare_revision(db, id, &metadata)?;
        if !self.fits(db, id, previous, &metadata)? {
            return read_task_row(db, metadata_query, id, legacy_edits)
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
