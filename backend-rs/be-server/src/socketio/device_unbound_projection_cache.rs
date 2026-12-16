// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Per-socket negative cache for mid-turn Runtime streaming events that have no
//! durable project Issue execution or project chat activity binding.
//!
//! `runtime:event` frames are processed strictly serially per device socket.
//! Without caching, a burst of personal-task commentary/delta frames opens a
//! MySQL transaction per frame and can back up the ordered Socket.IO relay by
//! tens of seconds under load. Turn boundaries (`response.created`,
//! `response.in_progress`, and all terminal events) and subagent events always
//! bypass this cache and reconcile directly against MySQL.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::socketio::runtime_projection::{
    RuntimeIdentity, has_terminal_status, non_binding_runtime_event,
};

const UNBOUND_TTL: Duration = Duration::from_secs(1);
const MAX_ENTRIES: usize = 64;

struct UnboundEntry {
    user_id: i64,
    device_id: String,
    recorded_at: Instant,
    generation: u64,
}

#[derive(Default)]
struct CacheState {
    entries: HashMap<String, UnboundEntry>,
    order: VecDeque<(String, u64)>,
    next_generation: u64,
}

#[derive(Default)]
pub(super) struct UnboundProjectionCache {
    state: Mutex<CacheState>,
}

impl UnboundProjectionCache {
    pub(super) fn is_unbound(&self, user_id: i64, device_id: &str, runtime_task_id: &str) -> bool {
        self.is_unbound_at(user_id, device_id, runtime_task_id, Instant::now())
    }

    fn is_unbound_at(
        &self,
        user_id: i64,
        device_id: &str,
        runtime_task_id: &str,
        now: Instant,
    ) -> bool {
        let mut state = self
            .state
            .lock()
            .expect("unbound projection cache poisoned");
        let Some(entry) = state.entries.get(runtime_task_id) else {
            return false;
        };
        if now.saturating_duration_since(entry.recorded_at) >= UNBOUND_TTL {
            state.entries.remove(runtime_task_id);
            return false;
        }
        entry.user_id == user_id && entry.device_id == device_id
    }

    pub(super) fn record_unbound(&self, user_id: i64, device_id: &str, runtime_task_id: &str) {
        self.record_unbound_at(user_id, device_id, runtime_task_id, Instant::now());
    }

    fn record_unbound_at(
        &self,
        user_id: i64,
        device_id: &str,
        runtime_task_id: &str,
        now: Instant,
    ) {
        let mut state = self
            .state
            .lock()
            .expect("unbound projection cache poisoned");
        while state.entries.len() >= MAX_ENTRIES && !state.entries.contains_key(runtime_task_id) {
            let Some((oldest_key, oldest_generation)) = state.order.pop_front() else {
                state.entries.clear();
                break;
            };
            if state
                .entries
                .get(&oldest_key)
                .is_some_and(|entry| entry.generation == oldest_generation)
            {
                state.entries.remove(&oldest_key);
            }
        }
        state.next_generation = state.next_generation.wrapping_add(1);
        let generation = state.next_generation;
        state.entries.insert(
            runtime_task_id.to_owned(),
            UnboundEntry {
                user_id,
                device_id: device_id.to_owned(),
                recorded_at: now,
                generation,
            },
        );
        state
            .order
            .push_back((runtime_task_id.to_owned(), generation));
        // Compact stale queue markers lazily so order length stays O(MAX_ENTRIES).
        while state.order.len() > MAX_ENTRIES * 2 {
            let Some((key, entry_generation)) = state.order.pop_front() else {
                break;
            };
            if state
                .entries
                .get(&key)
                .is_some_and(|entry| entry.generation == entry_generation)
            {
                state.order.push_back((key, entry_generation));
                break;
            }
        }
    }

    pub(super) fn evict(&self, user_id: i64, device_id: &str, runtime_task_id: &str) {
        let mut state = self
            .state
            .lock()
            .expect("unbound projection cache poisoned");
        if state
            .entries
            .get(runtime_task_id)
            .is_some_and(|entry| entry.user_id == user_id && entry.device_id == device_id)
        {
            state.entries.remove(runtime_task_id);
        }
    }
}

/// Only non-terminal mid-turn streaming/progress or non-binding events without
/// subagent payloads may skip the MySQL projection read when the task was just
/// verified unbound.
pub(super) fn can_skip_when_unbound(identity: &RuntimeIdentity<'_>) -> bool {
    !identity.is_private_discussion()
        && !has_terminal_status(identity.event_name, identity.payload)
        && !has_subagent_payload(identity)
        && (is_mid_turn_streaming_event(identity.event_name)
            || non_binding_runtime_event(identity.event_name))
}

/// Non-terminal events (including `response.created` / `response.in_progress`)
/// may populate the negative cache once MySQL confirms zero execution/chat
/// bindings. Terminal events evict so the next turn starts cleanly.
pub(super) fn may_record_unbound(identity: &RuntimeIdentity<'_>) -> bool {
    !identity.is_private_discussion()
        && !has_terminal_status(identity.event_name, identity.payload)
        && !has_subagent_payload(identity)
        && (is_mid_turn_streaming_event(identity.event_name)
            || non_binding_runtime_event(identity.event_name)
            || matches!(
                identity.event_name,
                "response.created" | "response.in_progress"
            ))
}

fn is_mid_turn_streaming_event(event_name: &str) -> bool {
    matches!(
        event_name,
        "response.output_text.delta"
            | "response.refusal.delta"
            | "response.output_text.done"
            | "response.output_item.added"
            | "response.output_item.done"
            | "response.content_part.added"
            | "response.content_part.done"
            | "response.block.created"
            | "response.block.updated"
            | "response.reasoning_text.delta"
            | "response.reasoning_text.done"
            | "response.reasoning_summary_text.delta"
            | "response.reasoning_summary_text.done"
            | "response.reasoning_summary_part.added"
            | "response.reasoning_summary_part.done"
            | "response.function_call_arguments.delta"
            | "response.function_call_arguments.done"
            | "response.custom_tool_call_input.delta"
            | "response.custom_tool_call_input.done"
            | "response.mcp_call_arguments.delta"
            | "response.mcp_call_arguments.done"
    )
}

fn has_subagent_payload(identity: &RuntimeIdentity<'_>) -> bool {
    identity.event_name.contains("subagent")
        || identity
            .payload
            .get("data")
            .and_then(Value::as_object)
            .is_some_and(|data| {
                ["subagent_name", "subagentName", "executor_name"]
                    .into_iter()
                    .any(|key| data.contains_key(key))
            })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn allowlist_permits_mid_turn_deltas_and_bypasses_boundaries_status_and_subagents() {
        for allowed in [
            "response.output_text.delta",
            "response.output_item.added",
            "response.output_item.done",
            "response.block.created",
            "response.block.updated",
            "response.reasoning_text.delta",
            "runtime.goal.updated",
            "thread/tokenUsage/updated",
            "runtime.turn.updated",
        ] {
            let envelope = json!({"event": allowed, "payload": {"taskId": "t1", "data": {}}});
            let identity = RuntimeIdentity::parse(&envelope).unwrap();
            assert!(can_skip_when_unbound(&identity), "{allowed} should skip");
            assert!(may_record_unbound(&identity), "{allowed} may record");
        }

        for boundary in ["response.created", "response.in_progress"] {
            let envelope = json!({"event": boundary, "payload": {"taskId": "t1", "data": {}}});
            let identity = RuntimeIdentity::parse(&envelope).unwrap();
            assert!(
                !can_skip_when_unbound(&identity),
                "{boundary} must re-check MySQL"
            );
            assert!(
                may_record_unbound(&identity),
                "{boundary} may seed negative cache when unbound"
            );
        }

        for terminal in [
            "response.completed",
            "response.failed",
            "response.incomplete",
            "error",
            "cancelled",
        ] {
            let envelope = json!({"event": terminal, "payload": {"taskId": "t1", "data": {}}});
            let identity = RuntimeIdentity::parse(&envelope).unwrap();
            assert!(!can_skip_when_unbound(&identity), "{terminal} must bypass");
            assert!(!may_record_unbound(&identity), "{terminal} must not record");
        }

        let terminal_payload_status = json!({
            "event": "response.block.updated",
            "payload": {"taskId": "t1", "data": {"status": "completed"}}
        });
        let identity = RuntimeIdentity::parse(&terminal_payload_status).unwrap();
        assert!(!can_skip_when_unbound(&identity));
        assert!(!may_record_unbound(&identity));

        let private_discussion = json!({
            "event": "response.output_text.delta",
            "payload": {"taskId": "t1", "conversationContext": "private_discussion", "data": {}}
        });
        let identity = RuntimeIdentity::parse(&private_discussion).unwrap();
        assert!(!can_skip_when_unbound(&identity));
        assert!(!may_record_unbound(&identity));

        let subagent = json!({
            "event": "response.output_text.delta",
            "payload": {"taskId": "t1", "data": {"subagent_name": "worker"}}
        });
        let identity = RuntimeIdentity::parse(&subagent).unwrap();
        assert!(!can_skip_when_unbound(&identity));
        assert!(!may_record_unbound(&identity));
    }

    #[test]
    fn cache_hits_within_ttl_isolates_owner_and_evicts_oldest_without_flushing() {
        let cache = UnboundProjectionCache::default();
        let t0 = Instant::now();
        assert!(!cache.is_unbound_at(1, "dev-1", "task-1", t0));

        cache.record_unbound_at(1, "dev-1", "task-1", t0);
        assert!(cache.is_unbound_at(1, "dev-1", "task-1", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(2, "dev-1", "task-1", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(1, "dev-2", "task-1", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(1, "dev-1", "task-2", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(1, "dev-1", "task-1", t0 + UNBOUND_TTL));

        cache.record_unbound_at(1, "dev-1", "task-1", t0);
        cache.evict(1, "dev-1", "task-1");
        assert!(!cache.is_unbound_at(1, "dev-1", "task-1", t0));

        for index in 0..(MAX_ENTRIES + 5) {
            cache.record_unbound_at(1, "dev-1", &format!("task-{index}"), t0);
        }
        assert_eq!(cache.state.lock().unwrap().entries.len(), MAX_ENTRIES);
        // Oldest 5 entries were evicted; newer entries remain hot (no full flush).
        assert!(!cache.is_unbound_at(1, "dev-1", "task-0", t0));
        assert!(cache.is_unbound_at(1, "dev-1", "task-5", t0));
        assert!(cache.is_unbound_at(1, "dev-1", &format!("task-{}", MAX_ENTRIES + 4), t0));
    }
}
