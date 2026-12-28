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
        appended: Vec<Value>,
        presentations: Vec<(usize, Value)>,
    },
}

#[derive(Default)]
struct TurnChanges {
    ci_generations: Option<Vec<u64>>,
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
        let tasks = if let Some(plans) = plans {
            plans
                .into_iter()
                .map(|(id, plan)| {
                    let change = match (plan, index.tasks.get(&id)) {
                        (Some(plan), Some(previous)) if plan.fits(previous) => {
                            plan.read(&tx, &id, previous)?
                        }
                        _ => match read_task_row(&tx, &id)? {
                            Some(task) => TaskRowChange::Full(task),
                            None => TaskRowChange::Deleted,
                        },
                    };
                    Ok((id, change))
                })
                .collect::<io::Result<Vec<_>>>()?
        } else {
            recover_gap(&tx, index, collection.as_mut().expect("full collection"))?
        };
        let native_visibility =
            native_restore::catalog_changes(&tx, tasks.iter().map(|(id, _)| id.clone()))?;
        tx.commit().map_err(io::Error::other)?;
        Ok(Some(DatabaseChanges {
            generation: current,
            collection,
            tasks,
            native_visibility,
        }))
    }
}

// A missing generation can hide additions, deletions or permission changes.
// Use the bulk startup readers in the same snapshot instead of guessing IDs.
fn recover_gap(
    db: &Connection,
    index: &RuntimeWorkIndex,
    collection: &mut PersistedRuntimeWorkIndex,
) -> io::Result<Vec<(String, TaskRowChange)>> {
    read_export_rows(db, collection)?;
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
    let mut metadata_changed = false;
    let mut last = generation;
    let mut query = db.prepare_cached(
        "SELECT c.task_ids, c.metadata_changed, t.clear_messages, t.message_ordinal, t.presentation_ordinal,
                r.generation IS NOT NULL, c.generation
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
            if let Some(plan) = plans.entry(id).or_insert_with_key(|id| {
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
                plan.record(
                    next,
                    collection,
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
    if last != current {
        return Ok((None, true));
    }
    Ok((Some(plans), metadata_changed))
}

impl TurnChanges {
    fn record(
        &mut self,
        generation: u64,
        collection: bool,
        clear: bool,
        message: Option<usize>,
        presentation: Option<usize>,
        replacement: bool,
    ) {
        if collection || clear || replacement || message.is_some() || presentation.is_some() {
            self.ci_generations = None;
        } else if let Some(generations) = &mut self.ci_generations {
            generations.push(generation);
        }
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

    fn read(
        self,
        db: &Connection,
        id: &str,
        previous: &RuntimeTaskLink,
    ) -> io::Result<TaskRowChange> {
        if let Some(generations) = &self.ci_generations {
            if let Some(changes) = ci_removals::read_changes(db, previous, generations)? {
                return Ok(TaskRowChange::CiRemovals(changes));
            }
        }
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
