// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, HashMap},
    time::{Duration, Instant},
};

use serde_json::{json, Map, Value};

use super::{background_commands::BackgroundCommands, RuntimeTaskLink};
use crate::{
    json_size::{encoded_len, encoded_len_within},
    runtime_work::runtime_handle_messages::{
        extract_assistant_message_text, extract_assistant_tail_from_messages, truncate_tail_chars,
        COMPLETED_TRANSCRIPT_ASSISTANT_TAIL, COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST,
        COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID, PROVIDER_HISTORY_THREAD_ID,
    },
};

pub(in crate::runtime_work) const MAX_COMPLETED_CACHE_TASKS: usize = 8;
pub(in crate::runtime_work) const MAX_COMPLETED_CACHE_MESSAGES_PER_TASK: usize = 32;
// Raw serialized JSON bytes. With serde_json `preserve_order`, heap amplification
// depends on payload shape (~2x-7x in our benchmarks, higher for tiny nested objects);
// 2 MiB completed + 1 MiB snapshot keeps resident cache memory tightly bounded.
pub(in crate::runtime_work) const MAX_COMPLETED_CACHE_BYTES_PER_TASK: usize = 512 * 1024;
pub(in crate::runtime_work) const MAX_COMPLETED_CACHE_TOTAL_BYTES: usize = 2 * 1024 * 1024;

pub(in crate::runtime_work) const MAX_SNAPSHOT_CACHE_TASKS: usize = 4;
pub(in crate::runtime_work) const MAX_SNAPSHOT_CACHE_MESSAGES_PER_TASK: usize = 40;
pub(in crate::runtime_work) const MAX_SNAPSHOT_CACHE_BYTES_PER_TASK: usize = 512 * 1024;
pub(in crate::runtime_work) const MAX_SNAPSHOT_CACHE_TOTAL_BYTES: usize = 1024 * 1024;

pub(in crate::runtime_work) const IDLE_CACHE_TTL: Duration = Duration::from_secs(120);
const ASSISTANT_TAIL_WINDOW_CHARS: usize = 2400;

pub(in crate::runtime_work) const COMPLETED_THREAD_KEY: &str = "completedTranscriptThreadId";
pub(in crate::runtime_work) const COMPLETED_MESSAGES_KEY: &str = "completedTranscriptMessages";
pub(in crate::runtime_work) const COMPLETED_BG_COUNT_KEY: &str =
    "completedTranscriptBackgroundTerminalCount";
pub(in crate::runtime_work) const SNAPSHOT_THREAD_KEY: &str = "transcriptSnapshotThreadId";
pub(in crate::runtime_work) const SNAPSHOT_MESSAGES_KEY: &str = "transcriptSnapshotMessages";
pub(in crate::runtime_work) const SNAPSHOT_PAGINATION_KEY: &str = "transcriptSnapshotPagination";

pub(in crate::runtime_work) fn measure_messages_bytes(messages: &[Value]) -> usize {
    messages.iter().map(encoded_len).sum()
}

/// Returns `Some(total_bytes)` if the encoded sum fits within `max_bytes`,
/// short-circuiting as soon as the limit is exceeded.
pub(in crate::runtime_work) fn measure_messages_bytes_within(
    messages: &[Value],
    max_bytes: usize,
) -> Option<usize> {
    let mut total = 0usize;
    for message in messages {
        let remaining = max_bytes.saturating_sub(total);
        let len = encoded_len_within(message, remaining)?;
        total = total.saturating_add(len);
        if total > max_bytes {
            return None;
        }
    }
    Some(total)
}

pub(in crate::runtime_work) fn task_can_evict_transcript_cache(task: &RuntimeTaskLink) -> bool {
    !task.ephemeral
        && !task.has_platform_history()
        && task.runtime.trim().eq_ignore_ascii_case("codex")
        && task
            .thread_id
            .as_deref()
            .is_some_and(|tid| !tid.trim().is_empty())
}

pub(in crate::runtime_work) fn set_assistant_tail_is_latest(
    handle: &mut Map<String, Value>,
    is_latest: bool,
) {
    if is_latest {
        handle.insert(
            COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST.to_owned(),
            Value::Bool(true),
        );
    } else {
        handle.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST);
    }
}

pub(in crate::runtime_work) fn record_evicted_history_metadata(
    handle: &mut Map<String, Value>,
    thread_id: &str,
    assistant_tail: Option<String>,
) -> bool {
    record_evicted_history_metadata_with_mode(handle, thread_id, assistant_tail, None, true)
}

pub(in crate::runtime_work) fn record_compacted_history_metadata(
    handle: &mut Map<String, Value>,
    thread_id: &str,
    assistant_tail: Option<String>,
    message_id: Option<String>,
) -> bool {
    record_evicted_history_metadata_with_mode(handle, thread_id, assistant_tail, message_id, true)
}

pub(in crate::runtime_work) fn record_evicted_history_metadata_if_absent(
    handle: &mut Map<String, Value>,
    thread_id: &str,
    assistant_tail: Option<String>,
) -> bool {
    record_evicted_history_metadata_with_mode(handle, thread_id, assistant_tail, None, false)
}

fn record_evicted_history_metadata_with_mode(
    handle: &mut Map<String, Value>,
    thread_id: &str,
    assistant_tail: Option<String>,
    compacted_message_id: Option<String>,
    overwrite_same_thread_tail: bool,
) -> bool {
    let thread_id = thread_id.trim();
    if thread_id.is_empty() {
        return false;
    }
    let same_thread = handle
        .get(PROVIDER_HISTORY_THREAD_ID)
        .and_then(Value::as_str)
        == Some(thread_id);
    if !same_thread {
        handle.insert(
            PROVIDER_HISTORY_THREAD_ID.to_owned(),
            Value::String(thread_id.to_owned()),
        );
        handle.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL);
        handle.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID);
        handle.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST);
    }
    let should_write_tail = !same_thread
        || overwrite_same_thread_tail
        || handle
            .get(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL)
            .and_then(Value::as_str)
            .is_none_or(str::is_empty);
    if should_write_tail {
        if let Some(tail) = assistant_tail.filter(|tail| !tail.is_empty()) {
            handle.insert(
                COMPLETED_TRANSCRIPT_ASSISTANT_TAIL.to_owned(),
                Value::String(tail),
            );
            if let Some(id) = compacted_message_id.filter(|id| !id.is_empty()) {
                handle.insert(
                    COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID.to_owned(),
                    Value::String(id),
                );
            } else {
                handle.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID);
            }
            return true;
        }
    }
    false
}

fn extract_evicted_assistant_tail(
    handle: &Map<String, Value>,
    thread_id: &str,
    evicted: &[Value],
) -> Option<String> {
    let compacted_id = (handle
        .get(PROVIDER_HISTORY_THREAD_ID)
        .and_then(Value::as_str)
        == Some(thread_id.trim()))
    .then(|| {
        handle
            .get(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID)
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
    })
    .flatten();
    for message in evicted.iter().rev() {
        if let Some(text) = extract_assistant_message_text(message) {
            return Some(truncate_tail_chars(text, ASSISTANT_TAIL_WINDOW_CHARS));
        }
        // Stop at the compacted message whose tail is already saved so an
        // earlier uncompacted message in `evicted` cannot overwrite it.
        if compacted_id.is_some() && message.get("id").and_then(Value::as_str) == compacted_id {
            return None;
        }
    }
    None
}

pub(in crate::runtime_work) fn preserve_evicted_messages_metadata_if_absent(
    handle: &mut Map<String, Value>,
    thread_id: &str,
    evicted: &[Value],
) -> bool {
    if evicted.is_empty() {
        return false;
    }
    let tail = extract_evicted_assistant_tail(handle, thread_id, evicted);
    record_evicted_history_metadata_if_absent(handle, thread_id, tail)
}

pub(in crate::runtime_work) fn preserve_evicted_messages_metadata(
    handle: &mut Map<String, Value>,
    thread_id: &str,
    evicted: &[Value],
) -> bool {
    if evicted.is_empty() {
        return false;
    }
    let tail = extract_evicted_assistant_tail(handle, thread_id, evicted);
    record_evicted_history_metadata(handle, thread_id, tail)
}

fn is_running_command_block(block: &Value) -> bool {
    block["render_payload"]["kind"] == "command_execution"
        && block["render_payload"]["status"] == "inProgress"
        && !matches!(block["status"].as_str(), Some("done" | "error"))
}

fn is_preserved_runtime_item(item: &Value) -> bool {
    if item["type"] != "block" {
        return false;
    }
    let block = &item["block"];
    is_running_command_block(block)
        || block["tool_name"] == "auto_approval_review"
        || matches!(
            block["render_payload"]["kind"].as_str(),
            Some("user_input" | "elicitation" | "approval")
        )
        || matches!(
            block["tool_name"].as_str(),
            Some("request_user_input" | "ask_user_question")
        )
}

pub(in crate::runtime_work) fn message_has_running_command(message: &Value) -> bool {
    ["blocks", "runtimeItems"].into_iter().any(|key| {
        message[key].as_array().into_iter().flatten().any(|item| {
            let block = if key == "runtimeItems" {
                &item["block"]
            } else {
                item
            };
            is_running_command_block(block)
        })
    })
}

/// Shrinks an oversized completed message that must remain pinned because it
/// owns a running background command, keeping live command blocks, interactive
/// prompts/approvals, and neighbor ID stubs for timeline ordering.
pub(in crate::runtime_work) fn compact_pinned_completed_message(
    message: &mut Value,
    max_bytes: usize,
) -> Option<String> {
    let tail = extract_assistant_tail_from_messages(std::slice::from_ref(message));
    let Some(object) = message.as_object_mut() else {
        return tail;
    };
    if let Some(blocks) = object.get_mut("blocks").and_then(Value::as_array_mut) {
        blocks.retain(is_running_command_block);
    }
    if let Some(items) = object.get_mut("runtimeItems").and_then(Value::as_array_mut) {
        for item in items.iter_mut() {
            if is_preserved_runtime_item(item) {
                continue;
            }
            if let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_owned) {
                *item = json!({ "id": id });
            } else {
                *item = Value::Null;
            }
        }
        items.retain(|item| !item.is_null());
    }
    if object.get("role").and_then(Value::as_str) == Some("assistant") {
        // Remove oversized text fields instead of replacing them with a truncated
        // suffix: the tail is already captured in `completedTranscriptAssistantTail`,
        // and omitting the field ensures merging with native history preserves
        // the full original reply rather than overwriting it.
        for field in ["content", "text"] {
            if object
                .get(field)
                .and_then(Value::as_str)
                .is_some_and(|text| text.chars().nth(ASSISTANT_TAIL_WINDOW_CHARS).is_some())
            {
                object.remove(field);
            }
        }
    }
    if encoded_len_within(object, max_bytes).is_none() {
        object.remove("fileChanges");
    }
    tail
}

#[derive(Clone, Debug)]
struct CacheEntry {
    seq: u64,
    bytes: usize,
    touched_at: Instant,
    pinned: bool,
}

/// Strictly O(log T) per-operation LRU + byte/count budget tracker.
/// Pinned tasks live outside `evictable`, so popping never scans pinned entries
/// and pinned tasks cannot thrash hot unpinned entries out of the cache.
#[derive(Clone)]
struct LruBudget {
    max_tasks: usize,
    max_total_bytes: usize,
    entries: HashMap<String, CacheEntry>,
    evictable: BTreeMap<u64, String>,
    total_bytes: usize,
    evictable_bytes: usize,
    next_seq: u64,
}

impl LruBudget {
    fn new(max_tasks: usize, max_total_bytes: usize) -> Self {
        Self {
            max_tasks,
            max_total_bytes,
            entries: HashMap::new(),
            evictable: BTreeMap::new(),
            total_bytes: 0,
            evictable_bytes: 0,
            next_seq: 0,
        }
    }

    fn record(&mut self, task_id: &str, bytes: usize, pinned: bool, now: Instant) {
        if bytes == 0 {
            self.remove(task_id);
            return;
        }
        if let Some(previous) = self.entries.remove(task_id) {
            self.total_bytes = self.total_bytes.saturating_sub(previous.bytes);
            if !previous.pinned {
                self.evictable_bytes = self.evictable_bytes.saturating_sub(previous.bytes);
                self.evictable.remove(&previous.seq);
            }
        }
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        if !pinned {
            self.evictable_bytes = self.evictable_bytes.saturating_add(bytes);
            self.evictable.insert(seq, task_id.to_owned());
        }
        self.entries.insert(
            task_id.to_owned(),
            CacheEntry {
                seq,
                bytes,
                touched_at: now,
                pinned,
            },
        );
    }

    /// Update pin state and byte count without promoting idle entries to MRU
    /// or resetting their idle expiration timestamp.
    fn sync_preserving_recency(&mut self, task_id: &str, bytes: usize, pinned: bool, now: Instant) {
        if bytes == 0 {
            self.remove(task_id);
            return;
        }
        let Some(existing) = self.entries.get_mut(task_id) else {
            self.record(task_id, bytes, pinned, now);
            return;
        };
        if existing.bytes == bytes && existing.pinned == pinned {
            return;
        }
        let old_bytes = existing.bytes;
        let old_pinned = existing.pinned;
        let seq = existing.seq;
        self.total_bytes = self
            .total_bytes
            .saturating_sub(old_bytes)
            .saturating_add(bytes);
        existing.bytes = bytes;
        existing.pinned = pinned;
        match (old_pinned, pinned) {
            (false, false) => {
                self.evictable_bytes = self
                    .evictable_bytes
                    .saturating_sub(old_bytes)
                    .saturating_add(bytes);
            }
            (false, true) => {
                self.evictable_bytes = self.evictable_bytes.saturating_sub(old_bytes);
                self.evictable.remove(&seq);
            }
            (true, false) => {
                // Start the idle TTL from the moment the task became unpinned.
                self.next_seq = self.next_seq.wrapping_add(1);
                let new_seq = self.next_seq;
                existing.seq = new_seq;
                existing.touched_at = now;
                self.evictable_bytes = self.evictable_bytes.saturating_add(bytes);
                self.evictable.insert(new_seq, task_id.to_owned());
            }
            (true, true) => {}
        }
    }

    fn remove(&mut self, task_id: &str) {
        if let Some(previous) = self.entries.remove(task_id) {
            self.total_bytes = self.total_bytes.saturating_sub(previous.bytes);
            if !previous.pinned {
                self.evictable_bytes = self.evictable_bytes.saturating_sub(previous.bytes);
                self.evictable.remove(&previous.seq);
            }
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.evictable.clear();
        self.total_bytes = 0;
        self.evictable_bytes = 0;
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    fn pop_evictions(&mut self, now: Instant, idle_ttl: Duration) -> Vec<String> {
        let mut evicted = Vec::new();
        while let Some((&oldest_seq, task_id)) = self.evictable.first_key_value() {
            let Some(entry) = self.entries.get(task_id) else {
                self.evictable.pop_first();
                continue;
            };
            let expired = now.saturating_duration_since(entry.touched_at) >= idle_ttl;
            let over_budget = self.evictable.len() > self.max_tasks
                || self.evictable_bytes > self.max_total_bytes;
            if !expired && !over_budget {
                break;
            }
            let Some((_, task_id)) = self.evictable.pop_first() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&task_id) {
                let _ = oldest_seq;
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
                self.evictable_bytes = self.evictable_bytes.saturating_sub(removed.bytes);
                evicted.push(task_id);
            }
        }
        evicted
    }
}

#[derive(Clone)]
pub(super) struct TranscriptCacheIndex {
    completed: LruBudget,
    snapshot: LruBudget,
    snapshot_bytes_by_task: HashMap<String, usize>,
    idle_ttl: Duration,
}

impl Default for TranscriptCacheIndex {
    fn default() -> Self {
        Self {
            completed: LruBudget::new(MAX_COMPLETED_CACHE_TASKS, MAX_COMPLETED_CACHE_TOTAL_BYTES),
            snapshot: LruBudget::new(MAX_SNAPSHOT_CACHE_TASKS, MAX_SNAPSHOT_CACHE_TOTAL_BYTES),
            snapshot_bytes_by_task: HashMap::new(),
            idle_ttl: IDLE_CACHE_TTL,
        }
    }
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(in crate::runtime_work) struct TranscriptCacheStats {
    pub(in crate::runtime_work) completed_tasks: usize,
    pub(in crate::runtime_work) completed_bytes: usize,
    pub(in crate::runtime_work) snapshot_tasks: usize,
    pub(in crate::runtime_work) snapshot_bytes: usize,
}

impl TranscriptCacheIndex {
    #[cfg(test)]
    pub(super) fn stats(&self) -> TranscriptCacheStats {
        TranscriptCacheStats {
            completed_tasks: self.completed.len(),
            completed_bytes: self.completed.total_bytes(),
            snapshot_tasks: self.snapshot.len(),
            snapshot_bytes: self.snapshot.total_bytes(),
        }
    }

    pub(super) fn clear(&mut self) {
        self.completed.clear();
        self.snapshot.clear();
        self.snapshot_bytes_by_task.clear();
    }

    pub(super) fn forget(&mut self, task_id: &str) {
        self.completed.remove(task_id);
        self.snapshot.remove(task_id);
        self.snapshot_bytes_by_task.remove(task_id);
    }

    pub(super) fn forget_snapshot(&mut self, task_id: &str) {
        self.snapshot.remove(task_id);
        self.snapshot_bytes_by_task.remove(task_id);
    }

    pub(super) fn forget_completed(&mut self, task_id: &str) {
        self.completed.remove(task_id);
    }

    pub(super) fn sync_completed(
        &mut self,
        task: &RuntimeTaskLink,
        commands: &BackgroundCommands,
        pinned_by_consumer: bool,
        now: Instant,
    ) {
        let bytes = commands.total_bytes(&task.local_task_id);
        if bytes == 0 {
            self.completed.remove(&task.local_task_id);
            return;
        }
        let pinned = task.running
            || pinned_by_consumer
            || commands.has_running_commands(&task.local_task_id)
            || !task_can_evict_transcript_cache(task);
        self.completed
            .record(&task.local_task_id, bytes, pinned, now);
    }

    pub(super) fn sync_completed_preserving_recency(
        &mut self,
        task: &RuntimeTaskLink,
        commands: &BackgroundCommands,
        pinned_by_consumer: bool,
        now: Instant,
    ) {
        let bytes = commands.total_bytes(&task.local_task_id);
        if bytes == 0 {
            self.completed.remove(&task.local_task_id);
            return;
        }
        let pinned = task.running
            || pinned_by_consumer
            || commands.has_running_commands(&task.local_task_id)
            || !task_can_evict_transcript_cache(task);
        self.completed
            .sync_preserving_recency(&task.local_task_id, bytes, pinned, now);
    }

    pub(super) fn sync_snapshot(
        &mut self,
        task: &RuntimeTaskLink,
        bytes: Option<usize>,
        pinned_by_consumer: bool,
        now: Instant,
    ) {
        let present = task
            .runtime_handle
            .get(SNAPSHOT_MESSAGES_KEY)
            .and_then(Value::as_array);
        let Some(messages) = present.filter(|rows| !rows.is_empty()) else {
            self.snapshot.remove(&task.local_task_id);
            self.snapshot_bytes_by_task.remove(&task.local_task_id);
            return;
        };
        let measured = bytes
            .or_else(|| {
                self.snapshot_bytes_by_task
                    .get(&task.local_task_id)
                    .copied()
            })
            .unwrap_or_else(|| measure_messages_bytes(messages));
        self.snapshot_bytes_by_task
            .insert(task.local_task_id.clone(), measured);
        let pinned = task.running || pinned_by_consumer || !task_can_evict_transcript_cache(task);
        self.snapshot
            .record(&task.local_task_id, measured, pinned, now);
    }

    pub(super) fn sync_snapshot_preserving_recency(
        &mut self,
        task: &RuntimeTaskLink,
        pinned_by_consumer: bool,
        now: Instant,
    ) {
        let present = task
            .runtime_handle
            .get(SNAPSHOT_MESSAGES_KEY)
            .and_then(Value::as_array);
        let Some(messages) = present.filter(|rows| !rows.is_empty()) else {
            self.snapshot.remove(&task.local_task_id);
            self.snapshot_bytes_by_task.remove(&task.local_task_id);
            return;
        };
        let measured = self
            .snapshot_bytes_by_task
            .get(&task.local_task_id)
            .copied()
            .unwrap_or_else(|| {
                let bytes = measure_messages_bytes(messages);
                self.snapshot_bytes_by_task
                    .insert(task.local_task_id.clone(), bytes);
                bytes
            });
        let pinned = task.running || pinned_by_consumer || !task_can_evict_transcript_cache(task);
        self.snapshot
            .sync_preserving_recency(&task.local_task_id, measured, pinned, now);
    }

    pub(super) fn pop_completed_evictions(&mut self, now: Instant) -> Vec<String> {
        self.completed.pop_evictions(now, self.idle_ttl)
    }

    pub(super) fn pop_snapshot_evictions(&mut self, now: Instant) -> Vec<String> {
        let evicted = self.snapshot.pop_evictions(now, self.idle_ttl);
        for task_id in &evicted {
            self.snapshot_bytes_by_task.remove(task_id);
        }
        evicted
    }

    pub(super) fn evict_snapshot_from_task(
        &mut self,
        task: &mut RuntimeTaskLink,
        retired: &mut Vec<Value>,
    ) {
        if !task_can_evict_transcript_cache(task) {
            return;
        }
        let task_id = task.local_task_id.clone();
        self.snapshot.remove(&task_id);
        self.snapshot_bytes_by_task.remove(&task_id);
        let Some(handle) = task.runtime_handle.as_object_mut() else {
            return;
        };
        let thread_id = handle
            .get(SNAPSHOT_THREAD_KEY)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if let Some(Value::Array(messages)) = handle.remove(SNAPSHOT_MESSAGES_KEY) {
            if !thread_id.is_empty() && task.thread_id.as_deref() == Some(thread_id.as_str()) {
                let tail = extract_assistant_tail_from_messages(&messages);
                // Do not let an older snapshot eviction overwrite a fresher completed tail.
                record_evicted_history_metadata_if_absent(handle, &thread_id, tail);
            }
            retired.extend(messages);
        }
        handle.remove(SNAPSHOT_THREAD_KEY);
        handle.remove(SNAPSHOT_PAGINATION_KEY);
    }
}
