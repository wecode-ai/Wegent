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
        appended: Vec<Value>,
        presentations: Vec<(usize, Value)>,
    },
}

#[derive(Default)]
struct TurnChanges {
    clear_messages: bool,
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
                let change = match (plan, index.tasks.get(&id)) {
                    (Some(plan), Some(previous)) if plan.fits(previous) => plan.read(&tx, &id)?,
                    _ => match read_task_row(&tx, &id)? {
                        Some(task) => TaskRowChange::Full(task),
                        None => TaskRowChange::Deleted,
                    },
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
                r.generation IS NOT NULL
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
                .entry(id)
                .or_insert_with(|| Some(TurnChanges::default()))
            {
                plan.record(
                    clear,
                    row.get(3).map_err(io::Error::other)?,
                    row.get(4).map_err(io::Error::other)?,
                    row.get(5).map_err(io::Error::other)?,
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
        replacement: bool,
    ) {
        if clear {
            self.clear_messages = true;
            self.messages.clear();
        }
        if replacement {
            self.messages
                .extend(message.and_then(|ordinal| ordinal.checked_sub(1)));
        }
        self.messages.extend(message);
        self.presentations.extend(presentation);
    }

    fn fits(&self, previous: &RuntimeTaskLink) -> bool {
        let mut presentation_len = field_len(previous, "userMessagePresentations");
        let start = if self.clear_messages {
            0
        } else {
            field_len(previous, "messages")
        };
        self.messages
            .iter()
            .copied()
            .zip(start..)
            .all(|(actual, expected)| actual == expected)
            && self.presentations.iter().copied().all(|index| {
                if index == presentation_len {
                    presentation_len += 1;
                    true
                } else {
                    index < presentation_len
                }
            })
    }

    fn read(self, db: &Connection, id: &str) -> io::Result<TaskRowChange> {
        let Some((metadata, has_messages)) = read_task_metadata(db, id)? else {
            return Ok(TaskRowChange::Deleted);
        };
        let messages = read_turn_rows(
            db,
            id,
            &self.messages,
            "SELECT payload FROM runtime_work_messages WHERE task_id = ?1 AND ordinal = ?2",
        )?;
        let presentations = read_turn_rows(
            db,
            id,
            &self.presentations,
            "SELECT payload FROM runtime_work_presentations WHERE task_id = ?1 AND ordinal = ?2",
        )?;
        Ok(TaskRowChange::Delta {
            metadata,
            has_messages,
            clear_messages: self.clear_messages,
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
    ordinals
        .iter()
        .map(|&ordinal| {
            let payload: Vec<u8> = query
                .query_row(params![id, ordinal], |row| row.get(0))
                .map_err(io::Error::other)?;
            Ok((ordinal, serde_json::from_slice(&payload)?))
        })
        .collect()
}
