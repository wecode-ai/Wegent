// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde_json::{Map, Value};

use super::RuntimeTaskLink;

const THREAD: &str = "completedTranscriptThreadId";
const MESSAGES: &str = "completedTranscriptMessages";

/// Indexes the in-memory completed transcript cache, whose commands can outlive a turn.
#[derive(Clone, Default)]
pub(super) struct BackgroundCommands {
    tasks: BTreeMap<String, CompletedMessages>,
    running: usize,
}

#[derive(Clone, Default)]
pub(in crate::runtime_work) struct CompletedMessages {
    thread: String,
    indexed: usize,
    messages: BTreeMap<String, usize>,
    turns: BTreeMap<String, BTreeSet<usize>>,
    commands: BTreeMap<String, BTreeSet<BlockLocation>>,
    running: RunningCommands,
    counted: usize,
    #[cfg(test)]
    overlay_reads: std::cell::Cell<usize>,
}

// The terminal count comes from blocks. The timeline can have a different set
// of runtimeItems, including commands with no ID, so track those by position.
#[derive(Clone, Default)]
struct RunningCommands {
    blocks: usize,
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
        let Some(cached) = task.runtime_handle[MESSAGES].as_array_mut() else {
            return;
        };
        let state = self
            .tasks
            .get_mut(&task.local_task_id)
            .expect("completed transcript is indexed");
        for mut message in messages {
            let index = message["id"]
                .as_str()
                .and_then(|id| state.messages.get(id))
                .copied();
            if let Some(index) = index {
                merge(&mut message, &cached[index]);
                state.remove_message(index, &cached[index]);
                state.index_message(index, &message);
                cached[index] = message;
            } else {
                state.index_message(cached.len(), &message);
                cached.push(message);
            }
        }
        state.indexed = cached.len();
        self.sync(task);
    }

    pub(super) fn update(
        &mut self,
        task: &mut RuntimeTaskLink,
        id: &str,
        mut update: impl FnMut(&mut Map<String, Value>),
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
            if let Some(block) = block.as_object_mut() {
                update(block);
            }
            state
                .running
                .change(location, was_running, is_running(location, block));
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
