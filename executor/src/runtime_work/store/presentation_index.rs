// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

// The task owns the payloads. Only compact navigation previews are cached lazily.
#[derive(Clone, Default)]
pub(in crate::runtime_work) struct PresentationIndex {
    turns: HashMap<Option<String>, HashMap<String, BTreeSet<usize>>>,
    without_turn: HashMap<Option<String>, BTreeSet<usize>>,
    clients: HashMap<String, BTreeSet<usize>>,
    display_only_clients: HashMap<String, BTreeSet<usize>>,
    sources: HashMap<String, BTreeSet<usize>>,
    previews: Arc<BTreeMap<usize, Value>>,
    preview_cursor: usize,
    active: Arc<Vec<Value>>,
    pub(super) frozen: FrozenRows,
    pub(super) before_first_prompt: Option<Box<FrozenPrefix>>,
}

impl PresentationIndex {
    pub(in crate::runtime_work) fn build(task: &RuntimeTaskLink) -> Self {
        let mut index = Self::default();
        if let Some(rows) = task.runtime_handle["userMessagePresentations"].as_array() {
            for (ordinal, row) in rows.iter().enumerate() {
                index.update(ordinal, row, true);
            }
        }
        index
    }

    pub(super) fn replace(&mut self, ordinal: usize, before: &Value, after: &Value) {
        if let Some(old) = before["userMessagePresentations"].get(ordinal) {
            self.update(ordinal, old, false);
        }
        if let Some(new) = after["userMessagePresentations"].get(ordinal) {
            self.update(ordinal, new, true);
        }
    }

    pub(super) fn record(&mut self, handle: &mut Value, ordinal: usize, row: Value) {
        if let Some(old) = handle["userMessagePresentations"].get(ordinal) {
            self.update(ordinal, old, false);
        }
        self.update(ordinal, &row, true);
        crate::runtime_work::runtime_handle_messages::record_runtime_presentation_at(
            handle, row, ordinal,
        );
    }

    fn update(&mut self, ordinal: usize, row: &Value, insert: bool) {
        self.update_preview(ordinal, row, insert);
        let change = |map: &mut HashMap<String, BTreeSet<usize>>, key: &str| {
            if insert {
                map.entry(key.to_owned()).or_default().insert(ordinal);
            } else if let Some(group) = map.get_mut(key) {
                group.remove(&ordinal);
                if group.is_empty() {
                    map.remove(key);
                }
            }
        };
        let session = row["sessionThreadId"].as_str().map(str::to_owned);
        if let Some(turn) = row["turnId"].as_str().or_else(|| row["turn_id"].as_str()) {
            if insert {
                change(self.turns.entry(session).or_default(), turn);
            } else if let Some(turns) = self.turns.get_mut(&session) {
                change(turns, turn);
                if turns.is_empty() {
                    self.turns.remove(&session);
                }
            }
            if row["turnId"].is_string() && row["source"]["source"].is_string() {
                change(&mut self.sources, turn);
            }
        } else if insert {
            self.without_turn
                .entry(session)
                .or_default()
                .insert(ordinal);
        } else if let Some(rows) = self.without_turn.get_mut(&session) {
            rows.remove(&ordinal);
            if rows.is_empty() {
                self.without_turn.remove(&session);
            }
        }
        if let Some(client) = row
            .get("clientUserMessageId")
            .or_else(|| row.get("client_user_message_id"))
            .and_then(Value::as_str)
        {
            change(&mut self.clients, client);
        } else if let Some(alias) = row["client_user_message_id"].as_str() {
            // Display accepts a legacy alias behind a non-string primary key.
            // Native turn binding uses the alias only when the primary key is absent.
            change(&mut self.display_only_clients, alias);
        }
    }

    fn preview(row: &Value) -> Value {
        if !row.is_object() {
            return Value::Null;
        }
        let mut preview = crate::runtime_work::handler::navigation_presentation(row);
        preview["ensureVisible"] = row["ensureVisible"].clone();
        preview
    }

    pub(super) fn superseded_prompts(&self, task: &RuntimeTaskLink) -> BTreeSet<usize> {
        let turns: HashSet<_> = task.runtime_handle["supersededTranscriptTurnIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .collect();
        let scoped = self.turns.get(&task.thread_id);
        let legacy = self.turns.get(&None);
        turns
            .iter()
            .filter_map(|key| {
                scoped
                    .and_then(|map| map.get(*key))
                    .or_else(|| legacy.and_then(|map| map.get(*key)))
            })
            .flatten()
            .copied()
            .collect()
    }

    pub(super) fn retire_revision(&mut self, handle: &mut Value, ordinal: usize) {
        let row = &mut handle["userMessagePresentations"][ordinal];
        row["ensureVisible"] = Value::Bool(false);
        row["retiredByRevision"] = Value::Bool(true);
        self.update_preview(ordinal, row, false);
    }

    fn ensure_exclusive_previews(&mut self) {
        // A reader owns the old immutable snapshot. Rebuild in bounded batches
        // instead of copying the entire prefix under the writer lock.
        if Arc::get_mut(&mut self.previews).is_none() {
            self.previews = Arc::default();
            self.preview_cursor = 0;
        }
    }

    pub(super) fn update_preview(&mut self, ordinal: usize, row: &Value, insert: bool) {
        if ordinal >= self.preview_cursor {
            return;
        }
        self.ensure_exclusive_previews();
        let previews = Arc::get_mut(&mut self.previews).expect("Exclusive preview builder");
        if insert && row["retiredByRevision"] != true {
            previews.insert(ordinal, Self::preview(row));
        } else {
            previews.remove(&ordinal);
        }
    }

    fn warm_previews(&mut self, field: &Value) -> bool {
        let rows = field.as_array().map(Vec::as_slice).unwrap_or_default();
        if self.preview_cursor == rows.len() {
            return true;
        }
        if self.preview_cursor > rows.len() {
            self.previews = Arc::default();
            self.preview_cursor = 0;
        }
        self.ensure_exclusive_previews();
        let start = self.preview_cursor;
        let end = (start + 64).min(rows.len());
        let previews = Arc::get_mut(&mut self.previews).expect("Exclusive preview builder");
        for (offset, row) in rows[start..end].iter().enumerate() {
            if row["retiredByRevision"] != true {
                previews.insert(start + offset, Self::preview(row));
            }
        }
        self.preview_cursor = end;
        self.preview_cursor == rows.len()
    }

    pub(in crate::runtime_work) fn first_client_turn<'a>(
        &self,
        handle: &'a Value,
        client: &str,
    ) -> Option<&'a str> {
        // The first matching prompt owns the binding, even while its turn is pending.
        let ordinal = *self.clients.get(client)?.first()?;
        let row = &handle["userMessagePresentations"][ordinal];
        row.get("turnId")
            .or_else(|| row.get("turn_id"))
            .and_then(Value::as_str)
    }

    fn client_positions(&self, client: &str) -> impl Iterator<Item = &usize> {
        self.clients
            .get(client)
            .into_iter()
            .chain(self.display_only_clients.get(client))
            .flatten()
    }

    pub(in crate::runtime_work) fn has_bound_client(&self, handle: &Value, client: &str) -> bool {
        self.client_positions(client).any(|ordinal| {
            let row = &handle["userMessagePresentations"][*ordinal];
            row["turnId"]
                .as_str()
                .or_else(|| row["turn_id"].as_str())
                .is_some_and(|turn| !turn.trim().is_empty())
        })
    }

    pub(in crate::runtime_work) fn latest_source(&self, handle: &Value) -> Option<usize> {
        self.sources
            .get(handle["lastTurnId"].as_str()?)?
            .last()
            .copied()
    }

    // Preserve presentation order, including pending prompts and legacy rows
    // whose session was never recorded. Other threads need no inspection.
    pub(in crate::runtime_work) fn thread_candidates(&self, thread: &str) -> BTreeSet<usize> {
        [Some(thread.to_owned()), None]
            .iter()
            .flat_map(|session| {
                self.turns
                    .get(session)
                    .into_iter()
                    .flat_map(HashMap::values)
                    .chain(self.without_turn.get(session))
            })
            .flatten()
            .copied()
            .collect()
    }

    pub(in crate::runtime_work) fn matching(
        &self,
        thread_id: Option<&str>,
        turns: &HashSet<&str>,
        clients: &HashSet<&str>,
    ) -> BTreeSet<usize> {
        let scoped = self.turns.get(&thread_id.map(str::to_owned));
        let legacy = self.turns.get(&None);
        turns
            .iter()
            .flat_map(|key| {
                scoped
                    .and_then(|map| map.get(*key))
                    .into_iter()
                    .chain(legacy.and_then(|map| map.get(*key)))
            })
            .flatten()
            .chain(clients.iter().flat_map(|key| self.client_positions(key)))
            .copied()
            .collect()
    }
}

impl PresentationIndex {
    pub(super) fn clear_active(&mut self) -> Arc<Vec<Value>> {
        std::mem::take(&mut self.active)
    }

    fn warm(cache: &mut Arc<Vec<Value>>, field: &Value, project: fn(&Value) -> Value) -> bool {
        let rows = field.as_array().map(Vec::as_slice).unwrap_or_default();
        if cache.len() == rows.len() {
            return true;
        }
        if cache.len() > rows.len() || Arc::get_mut(cache).is_none() {
            *cache = Arc::default();
        }
        let values = Arc::get_mut(cache).expect("Exclusive preview builder");
        let end = (values.len() + 64).min(rows.len());
        values.extend(rows[values.len()..end].iter().map(project));
        end == rows.len()
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn navigation_link(
        &self,
        id: &str,
    ) -> Option<(RuntimeTaskLink, bool)> {
        self.refresh_index_from_disk_if_changed();
        let (mut snapshot, previews, active, native_cached) = loop {
            let mut index = self.index.lock().ok()?;
            let RuntimeWorkIndex {
                tasks,
                presentation_indexes,
                ..
            } = &mut *index;
            let task = tasks.get(id)?;
            if task.handoff_count == 0 || task.ephemeral || task.has_platform_history() {
                return Some((task.clone(), false));
            }
            let positions = presentation_indexes.get_mut(id)?;
            let handle = &task.runtime_handle;
            // Warm bounded batches, then clone the output outside the index lock.
            if !positions.warm_previews(&handle["userMessagePresentations"]) {
                continue;
            }
            let native = task.runtime.trim().eq_ignore_ascii_case("codex");
            if !native
                && !PresentationIndex::warm(
                    &mut positions.active,
                    &handle["messages"],
                    crate::runtime_work::handler::navigation_message,
                )
            {
                continue;
            }
            let mut snapshot = task.navigation_snapshot();
            // Native navigation reads the provider directly. Only the presence
            // of a cache or mapped turn matters to the unmaterialized guard.
            let native_cached =
                native && crate::runtime_work::handler::has_provider_history_evidence(task);
            if !native && task.runtime != "claude_code" {
                for field in ["completedTranscriptMessages", "transcriptSnapshotMessages"] {
                    if let Some(messages) = handle[field].as_array() {
                        snapshot.runtime_handle[field] = Value::Array(
                            messages
                                .iter()
                                .filter(|m| m.is_object())
                                .map(crate::runtime_work::handler::navigation_message)
                                .collect(),
                        );
                    }
                }
            }
            break (
                snapshot,
                positions.previews.clone(),
                positions.active.clone(),
                native_cached,
            );
        };
        snapshot.runtime_handle["userMessagePresentations"] =
            Value::Array(previews.values().cloned().collect());
        if !active.is_empty() {
            snapshot.runtime_handle["messages"] = Value::Array((*active).clone());
        }
        Some((snapshot, native_cached))
    }
}
