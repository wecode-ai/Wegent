// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde_json::{Map, Value};

use super::{
    transcript_cache::{
        compact_pinned_completed_message, message_has_running_command,
        preserve_evicted_messages_metadata, preserve_evicted_messages_metadata_if_absent,
        record_compacted_history_metadata, set_assistant_tail_is_latest, COMPLETED_BG_COUNT_KEY,
        COMPLETED_MESSAGES_KEY as MESSAGES, COMPLETED_THREAD_KEY as THREAD,
        MAX_COMPLETED_CACHE_BYTES_PER_TASK, MAX_COMPLETED_CACHE_MESSAGES_PER_TASK,
    },
    RuntimeTaskLink,
};
use crate::{
    json_size::{encoded_len, encoded_len_within},
    runtime_work::runtime_handle_messages::extract_assistant_message_text,
};

// Reclaim tombstones only when `tombstones >= TOMBSTONE_COMPACT_MIN` and
// `tombstones >= live_count`. Both prefix and non-contiguous evictions therefore
// run in O(log n) amortized time (never O(n^2) under sequential command finishes)
// while keeping array slack strictly bounded.
const TOMBSTONE_COMPACT_MIN: usize = 64;

/// Indexes the in-memory completed transcript cache, whose commands can outlive a turn.
#[derive(Clone, Default)]
pub(super) struct BackgroundCommands {
    tasks: BTreeMap<String, CompletedMessages>,
    running: usize,
    retired: Vec<Value>,
}

#[derive(Clone, Default)]
pub(in crate::runtime_work) struct CompletedMessages {
    thread: String,
    indexed: usize,
    // Logical offset of `messages[0]` so contiguous prefix evictions advance
    // in O(k log n) without shifting or rebuilding any maps/sets.
    base_offset: usize,
    // Count of `Value::Null` tombstone slots left by O(1) non-contiguous evictions.
    tombstones: usize,
    // Highest logical index whose assistant tail was written to `runtime_handle`.
    tail_recorded_logical: Option<usize>,
    messages: BTreeMap<String, usize>,
    turns: BTreeMap<String, BTreeSet<usize>>,
    commands: BTreeMap<String, BTreeSet<BlockLocation>>,
    running: RunningCommands,
    unpinned: BTreeSet<usize>,
    // Logical indices of live messages that currently carry non-empty assistant text.
    live_assistant_text: BTreeSet<usize>,
    message_bytes: Vec<usize>,
    total_bytes: usize,
    needs_trim: bool,
    counted: usize,
    #[cfg(test)]
    overlay_reads: std::cell::Cell<usize>,
}

// The terminal count comes from blocks. The timeline can have a different set
// of runtimeItems, including commands with no ID, so track those by position.
#[derive(Clone, Default)]
struct RunningCommands {
    blocks: usize,
    blocks_by_message: BTreeMap<usize, usize>,
    items: BTreeMap<usize, BTreeSet<usize>>,
}

impl RunningCommands {
    fn change(&mut self, location: BlockLocation, before: bool, after: bool) {
        if before == after {
            return;
        }
        if location.array == BlockArray::Blocks {
            self.blocks -= usize::from(before);
            self.blocks += usize::from(after);
            if after {
                *self.blocks_by_message.entry(location.message).or_default() += 1;
            } else if let Some(count) = self.blocks_by_message.get_mut(&location.message) {
                *count -= 1;
                if *count == 0 {
                    self.blocks_by_message.remove(&location.message);
                }
            }
        } else if after {
            self.items
                .entry(location.message)
                .or_default()
                .insert(location.item);
        } else if let Some(items) = self.items.get_mut(&location.message) {
            items.remove(&location.item);
            if items.is_empty() {
                self.items.remove(&location.message);
            }
        }
    }

    fn message_is_pinned(&self, message_index: usize) -> bool {
        self.blocks_by_message.contains_key(&message_index)
            || self.items.contains_key(&message_index)
    }

    fn is_empty(&self) -> bool {
        self.blocks == 0 && self.items.is_empty()
    }

    fn remap_messages(&mut self, remap: &impl Fn(usize) -> usize) {
        self.blocks_by_message = std::mem::take(&mut self.blocks_by_message)
            .into_iter()
            .map(|(message, count)| (remap(message), count))
            .collect();
        self.items = std::mem::take(&mut self.items)
            .into_iter()
            .map(|(message, items)| (remap(message), items))
            .collect();
    }
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
struct BlockLocation {
    message: usize,
    array: BlockArray,
    item: usize,
    rendered: bool,
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum BlockArray {
    Blocks,
    RuntimeItems,
}

impl BlockArray {
    fn key(self) -> &'static str {
        match self {
            Self::Blocks => "blocks",
            Self::RuntimeItems => "runtimeItems",
        }
    }

    fn block(self, item: &Value) -> &Value {
        match self {
            Self::Blocks => item,
            Self::RuntimeItems => &item["block"],
        }
    }

    fn block_mut(self, item: &mut Value) -> Option<&mut Value> {
        match self {
            Self::Blocks => Some(item),
            Self::RuntimeItems => item.get_mut("block"),
        }
    }
}

impl CompletedMessages {
    pub(in crate::runtime_work) fn overlay_positions(
        &self,
        turns: &HashSet<&str>,
    ) -> BTreeSet<usize> {
        let base = self.base_offset;
        turns
            .iter()
            .filter_map(|turn| self.turns.get(*turn))
            .flatten()
            .chain(self.running.items.keys())
            .filter_map(|&logical| logical.checked_sub(base))
            .collect()
    }

    pub(in crate::runtime_work) fn overlay_items<'a>(
        &'a self,
        ordinal: usize,
        message: &'a Value,
        on_page: bool,
    ) -> impl Iterator<Item = &'a Value> {
        let items = &message["runtimeItems"];
        let logical = self.base_offset + ordinal;
        // Only page turns can have native neighbors to preserve.
        let page = items.as_array().filter(|_| on_page);
        let live = self.running.items.get(&logical).filter(|_| !on_page);
        let selected = page
            .into_iter()
            .flatten()
            .chain(live.into_iter().flatten().map(move |&item| &items[item]));
        #[cfg(test)]
        let selected = selected.inspect(|_| self.overlay_reads.set(self.overlay_reads.get() + 1));
        selected
    }

    #[cfg(test)]
    pub(in crate::runtime_work) fn overlay_reads(&self) -> usize {
        self.overlay_reads.get()
    }

    fn index_message(&mut self, vec_index: usize, message: &Value) {
        if !message.is_object() {
            if vec_index == self.message_bytes.len() {
                self.message_bytes.push(0);
            } else if vec_index < self.message_bytes.len() {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(self.message_bytes[vec_index]);
                self.message_bytes[vec_index] = 0;
            } else {
                self.message_bytes.resize(vec_index + 1, 0);
            }
            self.tombstones += 1;
            return;
        }
        let logical = self.base_offset + vec_index;
        let bytes = encoded_len(message);
        if vec_index == self.message_bytes.len() {
            self.message_bytes.push(bytes);
        } else if vec_index < self.message_bytes.len() {
            self.total_bytes = self
                .total_bytes
                .saturating_sub(self.message_bytes[vec_index]);
            self.message_bytes[vec_index] = bytes;
        } else {
            self.message_bytes.resize(vec_index + 1, 0);
            self.message_bytes[vec_index] = bytes;
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        if let Some(id) = message["id"].as_str() {
            self.messages.entry(id.to_owned()).or_insert(logical);
        }
        if message["role"] == "assistant" && message["runtimeItems"].is_array() {
            let turn = message["turnId"].as_str().unwrap_or_default();
            self.turns
                .entry(turn.to_owned())
                .or_default()
                .insert(logical);
        }
        for_each_command(message, logical, |id, location, block| {
            if let Some(id) = id {
                self.commands
                    .entry(id.to_owned())
                    .or_default()
                    .insert(location);
            }
            self.running
                .change(location, false, is_running(location, block));
        });
        if self.running.message_is_pinned(logical) {
            self.unpinned.remove(&logical);
        } else {
            self.unpinned.insert(logical);
        }
        if extract_assistant_message_text(message).is_some() {
            self.live_assistant_text.insert(logical);
        } else {
            self.live_assistant_text.remove(&logical);
        }
    }

    fn remove_message(&mut self, logical: usize, message: &Value) {
        self.unpinned.remove(&logical);
        self.live_assistant_text.remove(&logical);
        let turn = message["turnId"].as_str().unwrap_or_default();
        if let Some(positions) = self.turns.get_mut(turn) {
            positions.remove(&logical);
            if positions.is_empty() {
                self.turns.remove(turn);
            }
        }
        for_each_command(message, logical, |id, location, block| {
            if let Some(id) = id {
                if let std::collections::btree_map::Entry::Occupied(mut entry) =
                    self.commands.entry(id.to_owned())
                {
                    entry.get_mut().remove(&location);
                    if entry.get().is_empty() {
                        entry.remove();
                    }
                }
            }
            self.running
                .change(location, is_running(location, block), false);
        });
    }

    fn evict_message_entry(&mut self, logical: usize, message: &Value) {
        self.remove_message(logical, message);
        if let Some(id) = message["id"].as_str() {
            if self.messages.get(id) == Some(&logical) {
                self.messages.remove(id);
            }
        }
    }

    fn compact_tombstones(&mut self, existing: &mut Vec<Value>) {
        let base = self.base_offset;
        let mut new_pos_by_old: Vec<Option<usize>> = vec![None; existing.len()];
        let mut write = 0;
        for read in 0..existing.len() {
            if existing[read].is_null() {
                continue;
            }
            new_pos_by_old[read] = Some(write);
            if write != read {
                existing.swap(write, read);
                if read < self.message_bytes.len() && write < self.message_bytes.len() {
                    self.message_bytes[write] = self.message_bytes[read];
                }
            }
            write += 1;
        }
        existing.truncate(write);
        self.message_bytes.truncate(write);
        let remap = |logical: usize| -> usize {
            logical
                .checked_sub(base)
                .and_then(|vec_idx| new_pos_by_old.get(vec_idx).copied().flatten())
                .unwrap_or(0)
        };
        for idx in self.messages.values_mut() {
            *idx = remap(*idx);
        }
        for positions in self.turns.values_mut() {
            *positions = positions.iter().map(|&idx| remap(idx)).collect();
        }
        for locations in self.commands.values_mut() {
            *locations = locations
                .iter()
                .map(|&loc| BlockLocation {
                    message: remap(loc.message),
                    ..loc
                })
                .collect();
        }
        self.running.remap_messages(&remap);
        self.unpinned = self.unpinned.iter().map(|&idx| remap(idx)).collect();
        self.live_assistant_text = self
            .live_assistant_text
            .iter()
            .map(|&idx| remap(idx))
            .collect();
        self.tail_recorded_logical = self.tail_recorded_logical.and_then(|logical| {
            let vec_idx = logical.checked_sub(base)?;
            let before = new_pos_by_old
                .iter()
                .take(vec_idx)
                .filter(|slot| slot.is_some())
                .count();
            Some(before)
        });
        self.base_offset = 0;
        self.tombstones = 0;
        self.indexed = existing.len();
    }
    fn assistant_tail_is_latest(&self) -> bool {
        self.tail_recorded_logical.is_some_and(|recorded| {
            self.live_assistant_text
                .last()
                .is_none_or(|&newest_live| recorded > newest_live)
        })
    }

    fn reclaim_tombstones(&mut self, existing: &mut Vec<Value>) {
        // Fast path: when every tombstone is contiguous at the front, advance
        // `base_offset` instead of rebuilding any index maps or sets.
        let leading_nulls = existing.iter().take_while(|value| value.is_null()).count();
        if leading_nulls > 0 && leading_nulls == self.tombstones {
            existing.drain(..leading_nulls);
            let bytes_drain = leading_nulls.min(self.message_bytes.len());
            self.message_bytes.drain(..bytes_drain);
            self.base_offset += leading_nulls;
            self.tombstones = 0;
            self.indexed = existing.len();
            return;
        }
        self.compact_tombstones(existing);
    }
}

impl BackgroundCommands {
    pub(super) fn completed(&self, task: &str) -> Option<&CompletedMessages> {
        self.tasks.get(task)
    }

    pub(super) fn running(&self) -> usize {
        self.running
    }

    pub(super) fn has_running_commands(&self, task: &str) -> bool {
        self.tasks
            .get(task)
            .is_some_and(|state| !state.running.is_empty())
    }

    pub(super) fn total_bytes(&self, task: &str) -> usize {
        self.tasks.get(task).map_or(0, |state| state.total_bytes)
    }

    pub(super) fn drain_retired(&mut self, target: &mut Vec<Value>) {
        if !self.retired.is_empty() {
            target.append(&mut self.retired);
        }
    }

    pub(super) fn evict_task(
        &mut self,
        task: &mut RuntimeTaskLink,
        preserve_cache: bool,
        retired: &mut Vec<Value>,
    ) -> bool {
        if preserve_cache
            || self.has_running_commands(&task.local_task_id)
            || !super::transcript_cache::task_can_evict_transcript_cache(task)
        {
            return false;
        }
        let previous = self.detach(&task.local_task_id);
        let tail_already_newer = previous
            .as_ref()
            .is_some_and(CompletedMessages::assistant_tail_is_latest);
        let Some(handle) = task.runtime_handle.as_object_mut() else {
            return true;
        };
        let thread_id = handle
            .get(THREAD)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if let Some(Value::Array(messages)) = handle.remove(MESSAGES) {
            if !thread_id.is_empty() && task.thread_id.as_deref() == Some(thread_id.as_str()) {
                if tail_already_newer {
                    // A newer reply was already evicted/compacted; do not let an older
                    // remaining message overwrite that fresher saved tail.
                    preserve_evicted_messages_metadata_if_absent(handle, &thread_id, &messages);
                } else {
                    preserve_evicted_messages_metadata(handle, &thread_id, &messages);
                }
            }
            retired.extend(messages);
        }
        set_assistant_tail_is_latest(handle, false);
        handle.remove(THREAD);
        handle.remove(COMPLETED_BG_COUNT_KEY);
        true
    }

    fn trim_task_to_budget(
        &mut self,
        task: &mut RuntimeTaskLink,
        preserve_cache: bool,
        max_messages: usize,
        max_bytes: usize,
    ) {
        let task_id = task.local_task_id.clone();
        if preserve_cache || !super::transcript_cache::task_can_evict_transcript_cache(task) {
            if let Some(state) = self.tasks.get_mut(&task_id) {
                state.needs_trim = false;
            }
            return;
        }
        let Some(state) = self.tasks.get_mut(&task_id) else {
            return;
        };
        state.needs_trim = false;
        if state.unpinned.len() <= max_messages && state.total_bytes <= max_bytes {
            return;
        }
        if state.unpinned.is_empty() {
            return;
        }
        // Pick oldest unpinned victims directly in O(k log n) without scanning pinned entries.
        let base = state.base_offset;
        let mut evicted_logical = Vec::new();
        while state.unpinned.len() > max_messages || state.total_bytes > max_bytes {
            let Some(logical) = state.unpinned.pop_first() else {
                break;
            };
            let vec_idx = logical.saturating_sub(base);
            let msg_bytes = state.message_bytes.get(vec_idx).copied().unwrap_or(0);
            state.total_bytes = state.total_bytes.saturating_sub(msg_bytes);
            evicted_logical.push(logical);
        }
        if evicted_logical.is_empty() {
            return;
        }
        let thread_id = state.thread.clone();
        let Some(handle) = task.runtime_handle.as_object_mut() else {
            return;
        };
        let Some(existing) = handle.get_mut(MESSAGES).and_then(Value::as_array_mut) else {
            self.forget(&task_id);
            return;
        };
        let mut evicted = Vec::with_capacity(evicted_logical.len());
        // Evict each victim in O(log n) using in-place `Value::Null` tombstones;
        // never shift `existing` per eviction (avoids O(n^2) under ordered finishes).
        for &logical in &evicted_logical {
            let Some(vec_idx) = logical.checked_sub(base) else {
                continue;
            };
            let Some(slot) = existing.get_mut(vec_idx) else {
                continue;
            };
            let message = std::mem::replace(slot, Value::Null);
            state.evict_message_entry(logical, &message);
            if let Some(bytes) = state.message_bytes.get_mut(vec_idx) {
                *bytes = 0;
            }
            state.tombstones += 1;
            evicted.push(message);
        }
        let live_count = existing.len().saturating_sub(state.tombstones);
        let emptied = live_count == 0;
        let max_evicted = evicted_logical.last().copied().unwrap_or(0);
        if !thread_id.is_empty() && task.thread_id.as_deref() == Some(thread_id.as_str()) {
            let recorded_tail = if state
                .tail_recorded_logical
                .is_none_or(|recorded| max_evicted >= recorded)
            {
                preserve_evicted_messages_metadata(handle, &thread_id, &evicted)
            } else {
                // Keep the fresher tail already recorded by a newer evicted or compacted message.
                preserve_evicted_messages_metadata_if_absent(handle, &thread_id, &evicted)
            };
            if recorded_tail {
                state.tail_recorded_logical = Some(max_evicted);
            }
            set_assistant_tail_is_latest(handle, !emptied && state.assistant_tail_is_latest());
        }
        self.retired.extend(evicted);
        if emptied {
            handle.remove(MESSAGES);
            handle.remove(THREAD);
            handle.remove(COMPLETED_BG_COUNT_KEY);
            self.forget(&task_id);
        } else if state.tombstones >= TOMBSTONE_COMPACT_MIN && state.tombstones >= live_count {
            if let Some(existing) = handle.get_mut(MESSAGES).and_then(Value::as_array_mut) {
                state.reclaim_tombstones(existing);
            }
        }
    }

    pub(super) fn forget(&mut self, task: &str) {
        self.detach(task);
    }

    pub(super) fn detach(&mut self, task: &str) -> Option<CompletedMessages> {
        let previous = self.tasks.remove(task)?;
        self.running -= previous.counted;
        Some(previous)
    }

    // Metadata changes can detach the cached thread without replacing its messages.
    // In-place message and command replacements go through append and update.
    pub(super) fn sync(&mut self, task: &RuntimeTaskLink) {
        let handle = &task.runtime_handle;
        let Some((thread, messages)) = handle[THREAD].as_str().zip(handle[MESSAGES].as_array())
        else {
            self.forget(&task.local_task_id);
            return;
        };
        let state = self.tasks.entry(task.local_task_id.clone()).or_default();
        self.running -= state.counted;
        if state.thread != thread || state.indexed > messages.len() {
            *state = CompletedMessages {
                thread: thread.to_owned(),
                ..Default::default()
            };
        }
        if messages.len() > state.indexed {
            state.needs_trim = true;
        }
        for (index, message) in messages.iter().enumerate().skip(state.indexed) {
            state.index_message(index, message);
        }
        state.indexed = messages.len();
        state.counted = if task.runtime == "codex" && task.thread_id.as_deref() == Some(thread) {
            state.running.blocks
        } else {
            0
        };
        self.running += state.counted;
    }

    pub(super) fn trim_task(&mut self, task: &mut RuntimeTaskLink, preserve_cache: bool) {
        if !self
            .tasks
            .get(&task.local_task_id)
            .is_some_and(|state| state.needs_trim)
        {
            return;
        }
        self.trim_task_to_budget(
            task,
            preserve_cache,
            MAX_COMPLETED_CACHE_MESSAGES_PER_TASK,
            MAX_COMPLETED_CACHE_BYTES_PER_TASK,
        );
    }

    pub(super) fn mark_needs_trim(&mut self, task_id: &str) {
        if let Some(state) = self.tasks.get_mut(task_id) {
            if state.unpinned.len() > MAX_COMPLETED_CACHE_MESSAGES_PER_TASK
                || (state.total_bytes > MAX_COMPLETED_CACHE_BYTES_PER_TASK
                    && !state.unpinned.is_empty())
            {
                state.needs_trim = true;
            }
        }
    }

    pub(super) fn append(
        &mut self,
        task: &mut RuntimeTaskLink,
        thread: &str,
        messages: Vec<Value>,
        preserve_cache: bool,
        merge: impl Fn(&mut Value, &Value),
    ) {
        if thread.trim().is_empty() {
            return;
        }
        if !task.runtime_handle.is_object() {
            task.runtime_handle = Value::Object(Map::new());
        }
        if task.runtime_handle[THREAD] != thread || !task.runtime_handle[MESSAGES].is_array() {
            self.forget(&task.local_task_id);
            task.runtime_handle[MESSAGES] = Value::Array(Vec::new());
            task.runtime_handle[THREAD] = Value::String(thread.to_owned());
        }
        self.sync(task);
        let can_evict =
            !preserve_cache && super::transcript_cache::task_can_evict_transcript_cache(task);
        let Some(cached) = task.runtime_handle[MESSAGES].as_array_mut() else {
            return;
        };
        let state = self
            .tasks
            .get_mut(&task.local_task_id)
            .expect("completed transcript is indexed");
        let mut compacted_tail: Option<(usize, Option<String>, String)> = None;
        for mut message in messages {
            let logical = message["id"]
                .as_str()
                .and_then(|id| state.messages.get(id))
                .copied();
            if let Some(logical) = logical {
                let vec_index = logical.saturating_sub(state.base_offset);
                merge(&mut message, &cached[vec_index]);
                state.remove_message(logical, &cached[vec_index]);
                if can_evict
                    && message_has_running_command(&message)
                    && encoded_len_within(&message, MAX_COMPLETED_CACHE_BYTES_PER_TASK).is_none()
                {
                    let msg_id = message["id"].as_str().map(str::to_owned);
                    if let Some(tail) = compact_pinned_completed_message(
                        &mut message,
                        MAX_COMPLETED_CACHE_BYTES_PER_TASK,
                    ) {
                        if compacted_tail
                            .as_ref()
                            .is_none_or(|(prev, _, _)| logical >= *prev)
                        {
                            compacted_tail = Some((logical, msg_id, tail));
                        }
                    }
                }
                state.index_message(vec_index, &message);
                cached[vec_index] = message;
            } else {
                let next_index = cached.len();
                let next_logical = state.base_offset + next_index;
                if can_evict
                    && message_has_running_command(&message)
                    && encoded_len_within(&message, MAX_COMPLETED_CACHE_BYTES_PER_TASK).is_none()
                {
                    let msg_id = message["id"].as_str().map(str::to_owned);
                    if let Some(tail) = compact_pinned_completed_message(
                        &mut message,
                        MAX_COMPLETED_CACHE_BYTES_PER_TASK,
                    ) {
                        if compacted_tail
                            .as_ref()
                            .is_none_or(|(prev, _, _)| next_logical >= *prev)
                        {
                            compacted_tail = Some((next_logical, msg_id, tail));
                        }
                    }
                }
                state.index_message(next_index, &message);
                cached.push(message);
            }
        }
        state.indexed = cached.len();
        if state.unpinned.len() > MAX_COMPLETED_CACHE_MESSAGES_PER_TASK
            || (state.total_bytes > MAX_COMPLETED_CACHE_BYTES_PER_TASK
                && !state.unpinned.is_empty())
        {
            state.needs_trim = true;
        }
        if let Some((compacted_logical, compacted_id, tail)) = compacted_tail {
            if state
                .tail_recorded_logical
                .is_none_or(|recorded| compacted_logical >= recorded)
            {
                if let Some(handle) = task.runtime_handle.as_object_mut() {
                    if task.thread_id.as_deref() == Some(thread)
                        && record_compacted_history_metadata(
                            handle,
                            thread,
                            Some(tail),
                            compacted_id,
                        )
                    {
                        state.tail_recorded_logical = Some(compacted_logical);
                    }
                }
            }
        }
        if task.thread_id.as_deref() == Some(thread) {
            if let Some(handle) = task.runtime_handle.as_object_mut() {
                set_assistant_tail_is_latest(handle, state.assistant_tail_is_latest());
            }
        }
        self.trim_task_to_budget(
            task,
            preserve_cache,
            MAX_COMPLETED_CACHE_MESSAGES_PER_TASK,
            MAX_COMPLETED_CACHE_BYTES_PER_TASK,
        );
        self.sync(task);
    }

    pub(super) fn update(
        &mut self,
        task: &mut RuntimeTaskLink,
        id: &str,
        mut update: impl FnMut(&mut Map<String, Value>) -> isize,
    ) {
        self.sync(task);
        let Some(state) = self.tasks.get_mut(&task.local_task_id) else {
            return;
        };
        let Some(locations) = state.commands.get(id) else {
            return;
        };
        let messages = task.runtime_handle[MESSAGES]
            .as_array_mut()
            .expect("completed transcript is indexed");
        let base = state.base_offset;
        for &location in locations {
            let Some(vec_index) = location.message.checked_sub(base) else {
                continue;
            };
            let Some(block) = messages
                .get_mut(vec_index)
                .and_then(|message| message.get_mut(location.array.key()))
                .and_then(|items| items.get_mut(location.item))
                .and_then(|item| location.array.block_mut(item))
                .filter(|block| {
                    block["id"].as_str() == Some(id)
                        && block["render_payload"]["kind"] == "command_execution"
                })
            else {
                continue;
            };
            let was_running = is_running(location, block);
            let delta = if let Some(block) = block.as_object_mut() {
                update(block)
            } else {
                0
            };
            if delta != 0 {
                if let Some(msg_bytes) = state.message_bytes.get_mut(vec_index) {
                    if delta > 0 {
                        let add = delta as usize;
                        state.total_bytes = state.total_bytes.saturating_add(add);
                        *msg_bytes = msg_bytes.saturating_add(add);
                        if state.total_bytes > MAX_COMPLETED_CACHE_BYTES_PER_TASK
                            && !state.unpinned.is_empty()
                        {
                            state.needs_trim = true;
                        }
                    } else {
                        let sub = delta.unsigned_abs();
                        state.total_bytes = state.total_bytes.saturating_sub(sub);
                        *msg_bytes = msg_bytes.saturating_sub(sub);
                    }
                }
            }
            let now_running = is_running(location, block);
            let was_pinned = state.running.message_is_pinned(location.message);
            state.running.change(location, was_running, now_running);
            let now_pinned = state.running.message_is_pinned(location.message);
            if was_pinned && !now_pinned {
                state.unpinned.insert(location.message);
                if state.unpinned.len() > MAX_COMPLETED_CACHE_MESSAGES_PER_TASK
                    || state.total_bytes > MAX_COMPLETED_CACHE_BYTES_PER_TASK
                {
                    state.needs_trim = true;
                }
            } else if !was_pinned && now_pinned {
                state.unpinned.remove(&location.message);
            }
        }
        self.sync(task);
    }
}

fn for_each_command(
    message: &Value,
    index: usize,
    mut visit: impl FnMut(Option<&str>, BlockLocation, &Value),
) {
    for array in [BlockArray::Blocks, BlockArray::RuntimeItems] {
        for (item, value) in message[array.key()]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let block = array.block(value);
            if block["render_payload"]["kind"] == "command_execution" {
                visit(
                    block["id"].as_str(),
                    BlockLocation {
                        message: index,
                        array,
                        item,
                        rendered: array == BlockArray::Blocks
                            || (message["role"] == "assistant" && value["type"] == "block"),
                    },
                    block,
                );
            }
        }
    }
}

fn is_running(location: BlockLocation, block: &Value) -> bool {
    location.rendered
        && block["render_payload"]["status"] == "inProgress"
        && !matches!(block["status"].as_str(), Some("done" | "error"))
}
