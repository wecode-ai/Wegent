// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, BTreeSet};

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
pub(super) struct CompletedMessages {
    thread: String,
    indexed: usize,
    messages: BTreeMap<String, usize>,
    commands: BTreeMap<String, BTreeSet<BlockLocation>>,
    running: usize,
    counted: usize,
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
struct BlockLocation {
    message: usize,
    array: BlockArray,
    item: usize,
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
    fn index_message(&mut self, message_index: usize, message: &Value) {
        if let Some(id) = message["id"].as_str() {
            self.messages.entry(id.to_owned()).or_insert(message_index);
        }
        for_each_command(message, message_index, |id, location, block| {
            if let Some(id) = id {
                self.commands
                    .entry(id.to_owned())
                    .or_default()
                    .insert(location);
            }
            self.running += usize::from(is_running(location, block));
        });
    }

    fn remove_commands(&mut self, message_index: usize, message: &Value) {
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
            self.running -= usize::from(is_running(location, block));
        });
    }
}

impl BackgroundCommands {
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
            state.running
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
                state.remove_commands(index, &cached[index]);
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
            state.running -= usize::from(was_running);
            state.running += usize::from(is_running(location, block));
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
                    },
                    block,
                );
            }
        }
    }
}

fn is_running(location: BlockLocation, block: &Value) -> bool {
    // runtimeItems mirrors blocks for rendering and cannot contribute a second count.
    location.array == BlockArray::Blocks
        && block["render_payload"]["status"] == "inProgress"
        && !matches!(block["status"].as_str(), Some("done" | "error"))
}
