// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::HashMap, sync::Arc};

use hashlink::LinkedHashMap;
use serde_json::{Map, Value};

use super::{event_task_id, is_local_invalidation, ExecutorEventHub};

const EVENT_COALESCE_MAX_KEYS: usize = 1024;

// The timer publishes in first-seen order across tasks. A task boundary must
// publish only that task, in the same order, without walking unrelated work.
#[derive(Default)]
pub(super) struct PendingEvents {
    ordered: LinkedHashMap<Arc<CoalescingKey>, PendingEvent>,
    by_task: HashMap<Arc<str>, Vec<Arc<CoalescingKey>>>,
}

impl PendingEvents {
    pub(super) fn is_empty(&self) -> bool {
        self.ordered.is_empty()
    }

    pub(super) fn accept(&mut self, hub: &ExecutorEventHub, mut event: Value) {
        let Some(key) = coalescing_key(&event) else {
            if !is_local_invalidation(&event) {
                self.flush(hub, event_task_id(&event));
            }
            hub.publish(event);
            return;
        };

        if let Some(current) = self.ordered.get_mut(&key) {
            if current.merge(&mut event) {
                return;
            }
            self.flush(hub, Some(&key.task_id));
        } else if self.ordered.len() >= EVENT_COALESCE_MAX_KEYS {
            self.flush(hub, None);
        }
        let key = Arc::new(key);
        self.by_task
            .entry(Arc::clone(&key.task_id))
            .or_default()
            .push(Arc::clone(&key));
        self.ordered.insert(key, PendingEvent::new(event));
    }

    pub(super) fn flush(&mut self, hub: &ExecutorEventHub, task: Option<&str>) {
        if let Some(task) = task {
            for key in self.by_task.remove(task).unwrap_or_default() {
                let pending = self.ordered.remove(&key).expect("indexed pending event");
                hub.publish(pending.event);
            }
        } else {
            self.by_task.clear();
            for (_, pending) in self.ordered.drain() {
                hub.publish(pending.event);
            }
        }
    }
}

#[derive(Debug, Eq, Hash, PartialEq)]
struct CoalescingKey {
    task_id: Arc<str>,
    event: String,
    subtask_id: String,
    block_id: String,
}

fn coalescing_key(event: &Value) -> Option<CoalescingKey> {
    let event_name = event.get("event").and_then(Value::as_str)?;
    if !matches!(
        event_name,
        "response.block.updated"
            | "response.subagent.activity"
            | "runtime.plan.updated"
            | "runtime.goal.updated"
            | "thread/tokenUsage/updated"
    ) {
        return None;
    }
    let payload = event.get("payload")?;
    let task_id = event_task_id(event).filter(|id| !id.is_empty())?;
    let subtask_id = payload
        .get("subtaskId")
        .or_else(|| payload.get("subtask_id"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let block_id = payload
        .get("data")
        .and_then(|data| {
            data.get("block_id")
                .or_else(|| data.get("blockId"))
                .or_else(|| data.get("item_id"))
                .or_else(|| data.get("itemId"))
        })
        .and_then(Value::as_str)
        .unwrap_or_default();
    Some(CoalescingKey {
        task_id: Arc::from(task_id),
        event: event_name.to_owned(),
        subtask_id: subtask_id.to_owned(),
        block_id: block_id.to_owned(),
    })
}

type Updates = Map<String, Value>;

fn partial_updates(event: &mut Value) -> Option<&mut Updates> {
    let data = event.get_mut("payload")?.get_mut("data")?;
    if data.get("block").is_some() {
        return None;
    }
    data.get_mut("updates")?.as_object_mut()
}

struct PendingEvent {
    event: Value,
    // Only count code points once an incoming chunk actually checks an offset.
    content_chars: Option<u64>,
}

impl PendingEvent {
    fn new(event: Value) -> Self {
        Self {
            event,
            content_chars: None,
        }
    }

    fn merge(&mut self, next: &mut Value) -> bool {
        if self.event["event"] != "response.block.updated" {
            self.event = next.take();
            return true;
        }
        let (Some(current), Some(incoming)) =
            (partial_updates(&mut self.event), partial_updates(next))
        else {
            return false;
        };
        if !compatible_updates(current, incoming) {
            return false;
        }
        if let Some(offset) = incoming.get("content_offset").and_then(Value::as_u64) {
            let contiguous = current
                .get("content_offset")
                .and_then(Value::as_u64)
                .zip(current.get("content_delta").and_then(Value::as_str))
                .is_some_and(|(start, delta)| {
                    let chars = self
                        .content_chars
                        .get_or_insert_with(|| delta.chars().count() as u64);
                    start.checked_add(*chars) == Some(offset)
                });
            if !contiguous {
                return false;
            }
        }
        for (key, value) in std::mem::take(incoming) {
            if key == "content_offset" {
                continue;
            }
            if let (
                "content_delta" | "tool_output_delta",
                Some(Value::String(text)),
                Value::String(delta),
            ) = (key.as_str(), current.get_mut(&key), &value)
            {
                if let ("content_delta", Some(chars)) = (key.as_str(), &mut self.content_chars) {
                    *chars += delta.chars().count() as u64;
                }
                text.push_str(delta);
            } else {
                current.insert(key, value);
            }
        }
        true
    }
}

fn compatible_updates(current: &Updates, incoming: &Updates) -> bool {
    for (delta, snapshot) in [
        ("content_delta", "content"),
        ("tool_output_delta", "tool_output"),
    ] {
        if (current.contains_key(delta) && incoming.contains_key(snapshot))
            || (current.contains_key(snapshot) && incoming.contains_key(delta))
            || [current, incoming]
                .iter()
                .any(|updates| updates.get(delta).is_some_and(|value| !value.is_string()))
        {
            return false;
        }
    }
    !incoming.iter().any(|(key, next)| {
        current
            .get(key)
            .is_some_and(|before| (before.is_object() || next.is_object()) && before != next)
    })
}

#[cfg(test)]
mod tests {
    use super::{coalescing_key, PendingEvent};
    use serde_json::json;

    #[test]
    fn block_updates_coalesce_per_task_and_block() {
        let first = json!({
            "event": "response.block.updated",
            "payload": {
                "taskId": "task-1",
                "subtaskId": "turn-1",
                "data": {"block_id": "block-1"}
            }
        });
        let second = json!({
            "event": "response.block.updated",
            "payload": {
                "taskId": "task-2",
                "subtaskId": "turn-1",
                "data": {"block_id": "block-1"}
            }
        });

        assert_ne!(coalescing_key(&first), coalescing_key(&second));
    }

    #[test]
    fn block_updates_preserve_metadata_before_a_delta() {
        let mut pending = PendingEvent::new(json!({
            "event": "response.block.updated",
            "payload": {"data": {"updates": {"status": "streaming", "tool_name": "exec"}}}
        }));
        let mut next = json!({
            "event": "response.block.updated",
            "payload": {"data": {"updates": {"tool_output_delta": "tick-6\n"}}}
        });

        assert!(pending.merge(&mut next));
        assert_eq!(
            pending.event["payload"]["data"]["updates"],
            json!({
                "status": "streaming", "tool_name": "exec", "tool_output_delta": "tick-6\n"
            })
        );
    }

    #[test]
    fn positioned_text_deltas_keep_the_first_code_point_offset() {
        let event = |offset, delta| {
            json!({
                "event": "response.block.updated",
                "payload": {"data": {"updates": {"content_offset": offset, "content_delta": delta}}}
            })
        };
        let mut pending = PendingEvent::new(event(2, "看🙂"));
        assert!(pending.merge(&mut event(4, "结尾")));
        assert_eq!(
            pending.event["payload"]["data"]["updates"],
            json!({"content_offset": 2, "content_delta": "看🙂结尾"})
        );
        assert!(pending.merge(&mut event(6, "🙂")));
        assert_eq!(
            pending.event["payload"]["data"]["updates"]["content_delta"],
            "看🙂结尾🙂"
        );
        let original = pending.event.clone();
        assert!(!pending.merge(&mut event(3, "重复")));
        assert_eq!(pending.event, original);
    }

    #[test]
    fn full_block_snapshots_are_not_collapsed_with_partial_updates() {
        let mut pending = PendingEvent::new(json!({
            "event": "response.block.updated",
            "payload": {"data": {"updates": {"tool_output_delta": "tick-6\n"}}}
        }));
        let original = pending.event.clone();
        let mut next = json!({
            "event": "response.block.updated",
            "payload": {"data": {"block": {"tool_output": "snapshot"}}}
        });

        assert!(!pending.merge(&mut next));
        assert_eq!(pending.event, original);
        let mut snapshot = PendingEvent::new(next.clone());
        assert!(!snapshot.merge(&mut pending.event));
        assert_eq!(snapshot.event, next);
    }
}
