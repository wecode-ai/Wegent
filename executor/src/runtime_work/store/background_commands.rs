// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde_json::{Map, Value};

use super::{
    transcript_cache::{
        compact_pinned_completed_message, message_has_running_command,
        preserve_evicted_messages_metadata, record_evicted_history_metadata,
        COMPLETED_BG_COUNT_KEY, COMPLETED_MESSAGES_KEY as MESSAGES, COMPLETED_THREAD_KEY as THREAD,
        MAX_COMPLETED_CACHE_BYTES_PER_TASK, MAX_COMPLETED_CACHE_MESSAGES_PER_TASK,
    },
    RuntimeTaskLink,
};
use crate::json_size::encoded_len;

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
    messages: BTreeMap<String, usize>,
    turns: BTreeMap<String, BTreeSet<usize>>,
    commands: BTreeMap<String, BTreeSet<BlockLocation>>,
    running: RunningCommands,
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
    pinned_messages: usize,
}

impl RunningCommands {
    fn change(&mut self, location: BlockLocation, before: bool, after: bool) {
        if before == after {
            return;
        }
        let was_pinned = self.message_is_pinned(location.message);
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
        let is_pinned = self.message_is_pinned(location.message);
        match (was_pinned, is_pinned) {
            (false, true) => self.pinned_messages += 1,
            (true, false) => self.pinned_messages = self.pinned_messages.saturating_sub(1),
            _ => {}
        }
    }

    fn message_is_pinned(&self, message_index: usize) -> bool {
        self.blocks_by_message.contains_key(&message_index)
            || self.items.contains_key(&message_index)
    }

    fn is_empty(&self) -> bool {
        self.blocks == 0 && self.items.is_empty()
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
        turns
            .iter()
            .filter_map(|turn| self.turns.get(*turn))
            .flatten()
            .chain(self.running.items.keys())
            .copied()
            .collect()
    }

    pub(in crate::runtime_work) fn overlay_items<'a>(
        &'a self,
        ordinal: usize,
        message: &'a Value,
        on_page: bool,
    ) -> impl Iterator<Item = &'a Value> {
        let items = &message["runtimeItems"];
        // Only page turns can have native neighbors to preserve.
        let page = items.as_array().filter(|_| on_page);
        let live = self.running.items.get(&ordinal).filter(|_| !on_page);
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

    fn index_message(&mut self, message_index: usize, message: &Value) {
        let bytes = encoded_len(message);
        if message_index == self.message_bytes.len() {
            self.message_bytes.push(bytes);
        } else if message_index < self.message_bytes.len() {
            self.total_bytes = self
                .total_bytes
                .saturating_sub(self.message_bytes[message_index]);
            self.message_bytes[message_index] = bytes;
        } else {
            self.message_bytes.resize(message_index + 1, 0);
            self.message_bytes[message_index] = bytes;
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        if let Some(id) = message["id"].as_str() {
            self.messages.entry(id.to_owned()).or_insert(message_index);
        }
        if message["role"] == "assistant" && message["runtimeItems"].is_array() {
            let turn = message["turnId"].as_str().unwrap_or_default();
            self.turns
                .entry(turn.to_owned())
                .or_default()
                .insert(message_index);
        }
        for_each_command(message, message_index, |id, location, block| {
            if let Some(id) = id {
                self.commands
                    .entry(id.to_owned())
                    .or_default()
                    .insert(location);
            }
            self.running
                .change(location, false, is_running(location, block));
        });
    }

    fn remove_message(&mut self, message_index: usize, message: &Value) {
        let turn = message["turnId"].as_str().unwrap_or_default();
        if let Some(positions) = self.turns.get_mut(turn) {
            positions.remove(&message_index);
            if positions.is_empty() {
                self.turns.remove(turn);
            }
        }
        for_each_command(message, message_index, |id, location, block| {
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
        retired: &mut Vec<Value>,
    ) -> bool {
        if self.has_running_commands(&task.local_task_id)
            || !super::transcript_cache::task_can_evict_transcript_cache(task)
        {
            return false;
        }
        self.forget(&task.local_task_id);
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
                preserve_evicted_messages_metadata(handle, &thread_id, &messages);
            }
            retired.extend(messages);
        }
        handle.remove(THREAD);
        handle.remove(COMPLETED_BG_COUNT_KEY);
        true
    }

    fn trim_task_to_budget(
        &mut self,
        task: &mut RuntimeTaskLink,
        max_messages: usize,
        max_bytes: usize,
    ) {
        let task_id = task.local_task_id.clone();
        if !super::transcript_cache::task_can_evict_transcript_cache(task) {
            if let Some(state) = self.tasks.get_mut(&task_id) {
                state.needs_trim = false;
            }
            return;
        }
        let Some(state) = self.tasks.get_mut(&task_id) else {
            return;
        };
        state.needs_trim = false;
        let len = state.indexed;
        let unpinned_count = len.saturating_sub(state.running.pinned_messages);
        if unpinned_count <= max_messages && state.total_bytes <= max_bytes {
            return;
        }
        if unpinned_count == 0 {
            return;
        }
        let thread_id = state.thread.clone();
        let mut drop_flags = vec![false; len];
        let mut remaining_unpinned = unpinned_count;
        let mut remaining_bytes = state.total_bytes;
        for (index, &msg_bytes) in state.message_bytes.iter().enumerate() {
            if remaining_unpinned <= max_messages && remaining_bytes <= max_bytes {
                break;
            }
            if state.running.message_is_pinned(index) {
                continue;
            }
            drop_flags[index] = true;
            remaining_unpinned = remaining_unpinned.saturating_sub(1);
            remaining_bytes = remaining_bytes.saturating_sub(msg_bytes);
        }
        if !drop_flags.iter().any(|&drop| drop) {
            return;
        }
        let Some(handle) = task.runtime_handle.as_object_mut() else {
            return;
        };
        let Some(Value::Array(existing)) = handle.remove(MESSAGES) else {
            self.forget(&task_id);
            return;
        };
        let mut kept = Vec::with_capacity(existing.len());
        let mut evicted = Vec::new();
        for (index, message) in existing.into_iter().enumerate() {
            if drop_flags.get(index).copied().unwrap_or(false) {
                evicted.push(message);
            } else {
                kept.push(message);
            }
        }
        if !thread_id.is_empty() && task.thread_id.as_deref() == Some(thread_id.as_str()) {
            preserve_evicted_messages_metadata(handle, &thread_id, &evicted);
        }
        self.retired.extend(evicted);
        if kept.is_empty() {
            handle.remove(THREAD);
            handle.remove(COMPLETED_BG_COUNT_KEY);
            self.forget(&task_id);
        } else {
            handle.insert(MESSAGES.to_owned(), Value::Array(kept));
            self.forget(&task_id);
            self.sync(task);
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

    pub(super) fn trim_task(&mut self, task: &mut RuntimeTaskLink) {
        if !self
            .tasks
            .get(&task.local_task_id)
            .is_some_and(|state| state.needs_trim)
        {
            return;
        }
        self.trim_task_to_budget(
            task,
            MAX_COMPLETED_CACHE_MESSAGES_PER_TASK,
            MAX_COMPLETED_CACHE_BYTES_PER_TASK,
        );
    }

    pub(super) fn append(
        &mut self,
        task: &mut RuntimeTaskLink,
        thread: &str,
        messages: Vec<Value>,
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
        let can_evict = super::transcript_cache::task_can_evict_transcript_cache(task);
        let Some(cached) = task.runtime_handle[MESSAGES].as_array_mut() else {
            return;
        };
        let state = self
            .tasks
            .get_mut(&task.local_task_id)
            .expect("completed transcript is indexed");
        let mut compacted_tails = Vec::new();
        for mut message in messages {
            let index = message["id"]
                .as_str()
                .and_then(|id| state.messages.get(id))
                .copied();
            if let Some(index) = index {
                merge(&mut message, &cached[index]);
                state.remove_message(index, &cached[index]);
                if can_evict
                    && message_has_running_command(&message)
                    && encoded_len(&message) > MAX_COMPLETED_CACHE_BYTES_PER_TASK
                {
                    if let Some(tail) = compact_pinned_completed_message(
                        &mut message,
                        MAX_COMPLETED_CACHE_BYTES_PER_TASK,
                    ) {
                        compacted_tails.push(tail);
                    }
                }
                state.index_message(index, &message);
                cached[index] = message;
            } else {
                let next_index = cached.len();
                if can_evict
                    && message_has_running_command(&message)
                    && encoded_len(&message) > MAX_COMPLETED_CACHE_BYTES_PER_TASK
                {
                    if let Some(tail) = compact_pinned_completed_message(
                        &mut message,
                        MAX_COMPLETED_CACHE_BYTES_PER_TASK,
                    ) {
                        compacted_tails.push(tail);
                    }
                }
                state.index_message(next_index, &message);
                cached.push(message);
            }
        }
        state.indexed = cached.len();
        state.needs_trim = true;
        if let Some(tail) = compacted_tails.into_iter().last() {
            if let Some(handle) = task.runtime_handle.as_object_mut() {
                if task.thread_id.as_deref() == Some(thread) {
                    record_evicted_history_metadata(handle, thread, Some(tail));
                }
            }
        }
        self.trim_task_to_budget(
            task,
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
        for &location in locations {
            let Some(block) = messages
                .get_mut(location.message)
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
                if let Some(msg_bytes) = state.message_bytes.get_mut(location.message) {
                    if delta > 0 {
                        let add = delta as usize;
                        state.total_bytes = state.total_bytes.saturating_add(add);
                        *msg_bytes = msg_bytes.saturating_add(add);
                        state.needs_trim = true;
                    } else {
                        let sub = delta.unsigned_abs();
                        state.total_bytes = state.total_bytes.saturating_sub(sub);
                        *msg_bytes = msg_bytes.saturating_sub(sub);
                    }
                }
            }
            let now_running = is_running(location, block);
            if was_running && !now_running {
                state.needs_trim = true;
            }
            state.running.change(location, was_running, now_running);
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
