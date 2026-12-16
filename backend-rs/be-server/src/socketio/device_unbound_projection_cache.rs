// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Sharded process-wide negative cache for mid-turn Runtime streaming events
//! that have no durable project Issue execution or project chat activity
//! binding.
//!
//! `runtime:event` frames are processed strictly serially per device socket.
//! Without caching, a burst of personal-task commentary/delta frames opens a
//! MySQL transaction per frame and can back up the ordered Socket.IO relay by
//! tens of seconds under load. Turn boundaries (`response.created`,
//! `response.in_progress`, and all terminal events) and subagent events always
//! bypass this cache and reconcile directly against MySQL.
//!
//! Any binding writer (in-process project chat start, queued execution claim,
//! comment dispatch, reconcile, or cross-process Redis invalidation frames)
//! calls [`UnboundProjectionCache::invalidate`] immediately after commit,
//! eliminating stale skip windows. A per-shard invalidation epoch prevents an
//! in-flight MySQL read from re-caching a task bound concurrently without
//! disturbing unrelated tasks on other shards.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::socketio::runtime_projection::{
    RuntimeIdentity, has_terminal_status, non_binding_runtime_event,
};

#[path = "device_unbound_projection_cache_redis.rs"]
mod redis_store;

pub(crate) use redis_store::{
    RedisUnboundLookup, redis_bump_legacy_epoch, redis_clear_unbound, redis_lookup,
    redis_mark_bound, redis_mark_bound_once, redis_record_unbound_if_fresh, redis_snapshot_epoch,
};

const UNBOUND_TTL: Duration = Duration::from_secs(1);
const SHARD_COUNT: usize = 64;
const MAX_ENTRIES_PER_SHARD: usize = 16;
const INITIAL_MANAGER_SUFFIX: &str = "-manager-initial";

/// Returns `Some(runtime_task_id)` only when the raw ID is non-empty and
/// already matches its trimmed canonical form. Padded IDs (`" task-real"`) do
/// not match trimmed MySQL bindings and must never seed or hit the negative
/// cache under the trimmed key.
fn canonical_task_id(runtime_task_id: &str) -> Option<&str> {
    let trimmed = runtime_task_id.trim();
    if trimmed.is_empty() || trimmed != runtime_task_id {
        return None;
    }
    Some(runtime_task_id)
}

struct UnboundEntry {
    user_id: i64,
    device_id: String,
    recorded_at: Instant,
    generation: u64,
}

#[derive(Default)]
struct ShardState {
    entries: HashMap<String, UnboundEntry>,
    order: BTreeMap<u64, String>,
    next_generation: u64,
    initial_manager_entries: usize,
    /// Bounded local hint of currently known-bound `(task_id -> (user_id, device_id))`
    /// so bound streaming turns bypass Redis `MGET` completely (0 RTTs/delta).
    /// A hint hit only forces a MySQL query and can never cause a false skip.
    bound_hints: HashMap<String, (i64, String, u64)>,
    bound_order: BTreeMap<u64, String>,
}

impl ShardState {
    fn remove_entry(&mut self, runtime_task_id: &str) {
        if let Some(removed) = self.entries.remove(runtime_task_id) {
            self.order.remove(&removed.generation);
            if runtime_task_id.ends_with(INITIAL_MANAGER_SUFFIX) {
                self.initial_manager_entries = self.initial_manager_entries.saturating_sub(1);
            }
        }
    }

    fn remove_bound_hint(&mut self, runtime_task_id: &str) {
        if let Some((_, _, generation)) = self.bound_hints.remove(runtime_task_id) {
            self.bound_order.remove(&generation);
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.initial_manager_entries = 0;
        self.bound_hints.clear();
        self.bound_order.clear();
    }
}

#[derive(Default)]
struct Shard {
    state: RwLock<ShardState>,
    invalidation_epoch: AtomicU64,
}

struct CacheInner {
    shards: [Shard; SHARD_COUNT],
}

impl Default for CacheInner {
    fn default() -> Self {
        Self {
            shards: std::array::from_fn(|_| Shard::default()),
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct UnboundProjectionCache {
    inner: Arc<CacheInner>,
}

fn shard_index(runtime_task_id: &str) -> usize {
    // Strip the initial-manager suffix so `<base>` and `<base>-manager-initial`
    // always land on the same shard and share one invalidation epoch.
    let base = runtime_task_id
        .strip_suffix(INITIAL_MANAGER_SUFFIX)
        .unwrap_or(runtime_task_id);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in base.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    (hash as usize) & (SHARD_COUNT - 1)
}

impl UnboundProjectionCache {
    fn shard(&self, task_id: &str) -> &Shard {
        &self.inner.shards[shard_index(task_id)]
    }

    /// Captures the target shard's invalidation epoch before a MySQL projection
    /// read so a concurrent binding write cannot be overwritten by a stale
    /// unbound read.
    #[must_use]
    pub(crate) fn snapshot_epoch(&self, runtime_task_id: &str) -> u64 {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return 0;
        };
        self.shard(task_id)
            .invalidation_epoch
            .load(Ordering::Acquire)
    }

    pub(crate) fn is_unbound(&self, user_id: i64, device_id: &str, runtime_task_id: &str) -> bool {
        self.is_unbound_at(user_id, device_id, runtime_task_id, Instant::now())
    }

    #[cfg(test)]
    pub(crate) fn contains_raw_entry(&self, runtime_task_id: &str) -> bool {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return false;
        };
        self.shard(task_id)
            .state
            .read()
            .expect("unbound projection cache poisoned")
            .entries
            .contains_key(task_id)
    }

    fn is_unbound_at(
        &self,
        user_id: i64,
        device_id: &str,
        runtime_task_id: &str,
        now: Instant,
    ) -> bool {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return false;
        };
        let state = self
            .shard(task_id)
            .state
            .read()
            .expect("unbound projection cache poisoned");
        let Some(entry) = state.entries.get(task_id) else {
            return false;
        };
        if now.saturating_duration_since(entry.recorded_at) >= UNBOUND_TTL {
            return false;
        }
        entry.user_id == user_id && entry.device_id == device_id
    }

    /// Records an unbound task only if no binding invalidation ran on its shard
    /// since `observed_epoch` was captured prior to the MySQL projection query.
    pub(crate) fn record_unbound_if_fresh(
        &self,
        user_id: i64,
        device_id: &str,
        runtime_task_id: &str,
        observed_epoch: u64,
    ) {
        self.record_unbound_at(
            user_id,
            device_id,
            runtime_task_id,
            observed_epoch,
            Instant::now(),
        );
    }

    fn record_unbound_at(
        &self,
        user_id: i64,
        device_id: &str,
        runtime_task_id: &str,
        observed_epoch: u64,
        now: Instant,
    ) {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return;
        };
        let shard = self.shard(task_id);
        let mut state = shard
            .state
            .write()
            .expect("unbound projection cache poisoned");
        if shard.invalidation_epoch.load(Ordering::Acquire) != observed_epoch {
            return;
        }
        state.next_generation = state.next_generation.wrapping_add(1);
        let generation = state.next_generation;
        if let Some(existing) = state.entries.get_mut(task_id) {
            let old_generation = existing.generation;
            existing.user_id = user_id;
            if existing.device_id != device_id {
                device_id.clone_into(&mut existing.device_id);
            }
            existing.recorded_at = now;
            existing.generation = generation;
            if let Some(key) = state.order.remove(&old_generation) {
                state.order.insert(generation, key);
            } else {
                state.order.insert(generation, task_id.to_owned());
            }
            return;
        }
        while state.entries.len() >= MAX_ENTRIES_PER_SHARD {
            let Some((_, oldest_key)) = state.order.pop_first() else {
                state.clear();
                break;
            };
            if state.entries.remove(&oldest_key).is_some()
                && oldest_key.ends_with(INITIAL_MANAGER_SUFFIX)
            {
                state.initial_manager_entries = state.initial_manager_entries.saturating_sub(1);
            }
        }
        state.entries.insert(
            task_id.to_owned(),
            UnboundEntry {
                user_id,
                device_id: device_id.to_owned(),
                recorded_at: now,
                generation,
            },
        );
        if task_id.ends_with(INITIAL_MANAGER_SUFFIX) {
            state.initial_manager_entries += 1;
        }
        state.order.insert(generation, task_id.to_owned());
    }

    pub(crate) fn evict(&self, user_id: i64, device_id: &str, runtime_task_id: &str) {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return;
        };
        let shard = self.shard(task_id);
        // Fast path: bound tasks rarely have a negative entry, so avoid taking
        // a write lock on every bound streaming delta.
        {
            let state = shard
                .state
                .read()
                .expect("unbound projection cache poisoned");
            if !state
                .entries
                .get(task_id)
                .is_some_and(|entry| entry.user_id == user_id && entry.device_id == device_id)
            {
                return;
            }
        }
        let mut state = shard
            .state
            .write()
            .expect("unbound projection cache poisoned");
        if state
            .entries
            .get(task_id)
            .is_some_and(|entry| entry.user_id == user_id && entry.device_id == device_id)
        {
            state.remove_entry(task_id);
        }
    }

    /// Returns `true` when this task was recently observed bound in this
    /// process. Used to skip Redis negative-cache `MGET` on bound streaming
    /// turns (always safe: a hit queries MySQL directly).
    pub(crate) fn is_known_bound(
        &self,
        user_id: i64,
        device_id: &str,
        runtime_task_id: &str,
    ) -> bool {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return false;
        };
        let state = self
            .shard(task_id)
            .state
            .read()
            .expect("unbound projection cache poisoned");
        state
            .bound_hints
            .get(task_id)
            .is_some_and(|(uid, dev, _)| *uid == user_id && dev == device_id)
    }

    pub(crate) fn mark_known_bound(&self, user_id: i64, device_id: &str, runtime_task_id: &str) {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return;
        };
        if self.is_known_bound(user_id, device_id, task_id) {
            return;
        }
        let shard = self.shard(task_id);
        let mut state = shard
            .state
            .write()
            .expect("unbound projection cache poisoned");
        state.next_generation = state.next_generation.wrapping_add(1);
        let generation = state.next_generation;
        if let Some((uid, dev, old_gen)) = state.bound_hints.get_mut(task_id) {
            let old = *old_gen;
            *uid = user_id;
            if dev != device_id {
                device_id.clone_into(dev);
            }
            *old_gen = generation;
            if let Some(key) = state.bound_order.remove(&old) {
                state.bound_order.insert(generation, key);
            } else {
                state.bound_order.insert(generation, task_id.to_owned());
            }
            return;
        }
        while state.bound_hints.len() >= MAX_ENTRIES_PER_SHARD {
            let Some((_, oldest_key)) = state.bound_order.pop_first() else {
                state.bound_hints.clear();
                break;
            };
            state.bound_hints.remove(&oldest_key);
        }
        state.bound_hints.insert(
            task_id.to_owned(),
            (user_id, device_id.to_owned(), generation),
        );
        state.bound_order.insert(generation, task_id.to_owned());
    }

    pub(crate) fn clear_known_bound(&self, runtime_task_id: &str) {
        let Some(task_id) = canonical_task_id(runtime_task_id) else {
            return;
        };
        let shard = self.shard(task_id);
        {
            let state = shard
                .state
                .read()
                .expect("unbound projection cache poisoned");
            if !state.bound_hints.contains_key(task_id) {
                return;
            }
        }
        shard
            .state
            .write()
            .expect("unbound projection cache poisoned")
            .remove_bound_hint(task_id);
    }

    /// Evicts any cached unbound entry for `runtime_task_id` across all device
    /// aliases and advances the shard invalidation epoch so an in-flight MySQL
    /// read cannot re-insert stale unbound state.
    pub(crate) fn invalidate(&self, runtime_task_id: &str) {
        let task_id = runtime_task_id.trim();
        if task_id.is_empty() {
            return;
        }
        let shard = self.shard(task_id);
        let mut state = shard
            .state
            .write()
            .expect("unbound projection cache poisoned");
        shard.invalidation_epoch.fetch_add(1, Ordering::AcqRel);
        state.remove_entry(task_id);
        if let Some(base) = task_id.strip_suffix(INITIAL_MANAGER_SUFFIX) {
            state.remove_entry(base);
        } else if state.initial_manager_entries > 0 {
            let manager_task_id = format!("{task_id}{INITIAL_MANAGER_SUFFIX}");
            state.remove_entry(&manager_task_id);
        }
    }

    /// Defense-in-depth eviction for legacy Python-emitted `project_chat:created`
    /// frames whose client-visible payload intentionally omits `runtimeAddress`.
    pub(crate) fn invalidate_all(&self) {
        for shard in &self.inner.shards {
            let mut state = shard
                .state
                .write()
                .expect("unbound projection cache poisoned");
            shard.invalidation_epoch.fetch_add(1, Ordering::AcqRel);
            state.clear();
        }
    }
}

/// True when a `wework:project_chat:message:created` payload describes a newly
/// active agent message (`pending` or `streaming`).
pub(crate) fn is_active_agent_created_message(view: &Value) -> bool {
    let Some(object) = view.as_object() else {
        return false;
    };
    let is_agent = object
        .get("sender")
        .and_then(|sender| sender.get("type"))
        .and_then(Value::as_str)
        == Some("agent");
    let is_active = matches!(
        object.get("status").and_then(Value::as_str),
        Some("pending" | "streaming")
    );
    is_agent && is_active
}

/// Only non-terminal mid-turn streaming/progress or non-binding events without
/// subagent payloads may skip the MySQL projection read when the task was just
/// verified unbound.
pub(crate) fn can_skip_when_unbound(identity: &RuntimeIdentity<'_>) -> bool {
    !identity.is_private_discussion()
        && !has_terminal_status(identity.event_name, identity.payload)
        && !has_subagent_payload(identity)
        && (is_mid_turn_streaming_event(identity.event_name)
            || non_binding_runtime_event(identity.event_name))
}

/// Non-terminal events (including `response.created` / `response.in_progress`)
/// may populate the negative cache once MySQL confirms zero execution/chat
/// bindings. Terminal events evict so the next turn starts cleanly.
pub(crate) fn may_record_unbound(identity: &RuntimeIdentity<'_>) -> bool {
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
pub(crate) use tests::verify_binding_change_projection;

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
    fn cache_hits_within_ttl_isolates_owner_and_evicts_oldest_in_shard() {
        let cache = UnboundProjectionCache::default();
        let t0 = Instant::now();
        let epoch = cache.snapshot_epoch("task-1");
        assert!(!cache.is_unbound_at(1, "dev-1", "task-1", t0));

        // Padded task IDs must never seed or hit the canonical entry.
        let padded_epoch = cache.snapshot_epoch(" task-1");
        cache.record_unbound_at(1, "dev-1", " task-1", padded_epoch, t0);
        assert!(!cache.contains_raw_entry("task-1"));
        assert!(!cache.is_unbound_at(1, "dev-1", "task-1", t0));

        cache.record_unbound_at(1, "dev-1", "task-1", epoch, t0);
        assert!(cache.is_unbound_at(1, "dev-1", "task-1", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(1, "dev-1", " task-1", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(2, "dev-1", "task-1", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(1, "dev-2", "task-1", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(1, "dev-1", "task-2", t0 + Duration::from_millis(500)));
        assert!(!cache.is_unbound_at(1, "dev-1", "task-1", t0 + UNBOUND_TTL));

        // Refreshing an existing key reuses its entry and keeps order/entries invariant.
        cache.record_unbound_at(1, "dev-1", "task-1", epoch, t0 + Duration::from_millis(200));
        assert!(cache.is_unbound_at(1, "dev-1", "task-1", t0 + Duration::from_millis(900)));
        cache.evict(1, "dev-1", "task-1");
        assert!(!cache.is_unbound_at(1, "dev-1", "task-1", t0 + Duration::from_millis(900)));

        // Collect keys that hash to shard 0 and verify exact oldest-first eviction.
        let same_shard_keys: Vec<String> = (0usize..)
            .map(|index| format!("shard0-task-{index}"))
            .filter(|key| shard_index(key) == 0)
            .take(MAX_ENTRIES_PER_SHARD + 5)
            .collect();
        let shard0_epoch = cache.snapshot_epoch(&same_shard_keys[0]);
        for key in &same_shard_keys {
            cache.record_unbound_at(1, "dev-1", key, shard0_epoch, t0);
        }
        let shard0 = cache.inner.shards[0].state.read().unwrap();
        assert_eq!(shard0.entries.len(), MAX_ENTRIES_PER_SHARD);
        assert_eq!(shard0.order.len(), MAX_ENTRIES_PER_SHARD);
        drop(shard0);
        // Oldest 5 entries were evicted; newer entries remain hot (no full flush).
        assert!(!cache.is_unbound_at(1, "dev-1", &same_shard_keys[0], t0));
        assert!(!cache.is_unbound_at(1, "dev-1", &same_shard_keys[4], t0));
        assert!(cache.is_unbound_at(1, "dev-1", &same_shard_keys[5], t0));
        assert!(cache.is_unbound_at(1, "dev-1", same_shard_keys.last().unwrap(), t0));
    }

    #[test]
    fn active_invalidation_clears_task_variants_isolates_shards_and_blocks_stale_writes() {
        let cache = UnboundProjectionCache::default();
        let t0 = Instant::now();
        let bind_epoch = cache.snapshot_epoch("task-bind");
        let other_task = (0usize..)
            .map(|index| format!("other-shard-task-{index}"))
            .find(|key| shard_index(key) != shard_index("task-bind"))
            .unwrap();
        let other_epoch = cache.snapshot_epoch(&other_task);

        cache.record_unbound_at(1, "dev-alias-a", "task-bind", bind_epoch, t0);
        cache.record_unbound_at(
            1,
            "dev-alias-a",
            "task-bind-manager-initial",
            bind_epoch,
            t0,
        );
        assert!(cache.is_unbound_at(1, "dev-alias-a", "task-bind", t0));
        assert!(cache.is_unbound_at(1, "dev-alias-a", "task-bind-manager-initial", t0));

        cache.invalidate("task-bind");
        assert!(!cache.is_unbound_at(1, "dev-alias-a", "task-bind", t0));
        assert!(!cache.is_unbound_at(1, "dev-alias-a", "task-bind-manager-initial", t0));

        // Stale read from before invalidate on the same shard must not re-populate.
        cache.record_unbound_at(1, "dev-alias-a", "task-bind", bind_epoch, t0);
        assert!(!cache.is_unbound_at(1, "dev-alias-a", "task-bind", t0));

        // An unrelated task on a different shard is unaffected by task-bind's epoch bump.
        cache.record_unbound_at(2, "dev-other", &other_task, other_epoch, t0);
        assert!(cache.is_unbound_at(2, "dev-other", &other_task, t0));

        // Defense-in-depth invalidate_all clears every shard and advances epochs.
        cache.invalidate_all();
        assert!(!cache.is_unbound_at(2, "dev-other", &other_task, t0));
        assert!(is_active_agent_created_message(&json!({
            "sender": {"type": "agent", "id": "a1", "name": "Agent"},
            "status": "streaming",
            "content": "",
            "runtimeAddress": null,
        })));
        assert!(!is_active_agent_created_message(&json!({
            "sender": {"type": "agent", "id": "a1", "name": "Agent"},
            "status": "completed",
            "content": "done",
        })));
        assert!(!is_active_agent_created_message(&json!({
            "sender": {"type": "user", "id": "1", "name": "User"},
            "status": "sent",
        })));
    }

    /// Real-MySQL contract check: an unbound task cached on `response.created` must
    /// be invalidated immediately when a project binding is committed (or broadcast
    /// via the Redis adapter) so the very next mid-turn delta projects without
    /// waiting for TTL expiry.
    pub(crate) async fn verify_binding_change_projection(
        mysql: &brz_mysql::MysqlService,
    ) -> anyhow::Result<()> {
        use super::super::device_runtime_event::{
            PROJECT_CHAT_CREATED_EVENT, RUNTIME_NAMESPACE, project_chat_room, project_event,
        };
        use super::super::project_chat_messages::{
            InsertMessage, insert_message, load_message_by_id, message_view_with_actor,
            shared_message_payload,
        };
        use super::super::runtime::{
            CHAT_NAMESPACE, EXECUTOR_NAMESPACE, SocketEmitters, SocketRuntime, TERMINAL_NAMESPACE,
        };

        let app = crate::app_test_support::app(mysql.clone());
        let server = brz_socket_io::Server::builder().build().await?;
        for namespace in [
            CHAT_NAMESPACE,
            EXECUTOR_NAMESPACE,
            TERMINAL_NAMESPACE,
            RUNTIME_NAMESPACE,
        ] {
            server
                .io()
                .ns(namespace, async |_: brz_socket_io::extract::SocketRef| {});
        }
        let emitters = Arc::new(
            SocketEmitters::new(&server, None)
                .map_err(|error| anyhow::anyhow!("Socket.IO emitters: {error}"))?,
        );
        let (runtime, _workers) = SocketRuntime::new();
        runtime.install_emitters(Arc::clone(&emitters));
        runtime.install_unbound_projection_cache(app.unbound_projection_cache.clone());

        let device_id = "bind-cache-device";
        let task_id = "bind-cache-task";
        let created = json!({
            "event": "response.created",
            "payload": {
                "taskId": task_id,
                "deviceId": device_id,
                "eventSeq": 1,
                "data": {}
            }
        });
        assert!(
            !project_event(&app, &runtime, 7, device_id, &created)
                .await
                .map_err(|error| anyhow::anyhow!("{error}"))?,
            "unbound response.created must not project"
        );
        assert!(
            app.unbound_projection_cache.contains_raw_entry(task_id),
            "unbound response.created should physically populate the negative cache"
        );

        let pre_bind_delta = json!({
            "event": "response.output_text.delta",
            "payload": {
                "taskId": task_id,
                "deviceId": device_id,
                "eventSeq": 2,
                "data": {"delta": "before-bind"}
            }
        });
        assert!(
            !project_event(&app, &runtime, 7, device_id, &pre_bind_delta)
                .await
                .map_err(|error| anyhow::anyhow!("{error}"))?,
            "unbound delta while cached must remain unprojected"
        );

        // Immediately create a streaming project chat binding within the 1s TTL window.
        let inserted_id = insert_message(
            &app,
            &InsertMessage {
                message_id: "bind-cache-msg-1",
                client_message_id: "bind-cache-msg-1",
                project_id: "bind-cache-project",
                task_id: "bind-cache-issue",
                sender_type: "agent",
                sender_id: "bind-cache-agent",
                sender_name: "Bind Cache Agent",
                message_type: "agent_chunk",
                content: "",
                metadata: json!({"run_status": "running"}),
                trigger_message_id: "",
                reply_to_message_id: "",
                thread_root_message_id: "",
                agent_id: "bind-cache-agent",
                runtime_device_id: device_id,
                runtime_task_id: task_id,
                runtime_activity_key: "bind-cache-activity-1",
                status: "streaming",
            },
        )
        .await
        .map_err(|ack| anyhow::anyhow!("insert_message failed: {ack}"))?;

        assert!(
            !app.unbound_projection_cache.contains_raw_entry(task_id),
            "binding commit must physically evict the negative cache entry (not rely on TTL expiry)"
        );

        let post_bind_delta = json!({
            "event": "response.output_text.delta",
            "payload": {
                "taskId": task_id,
                "deviceId": device_id,
                "eventSeq": 3,
                "data": {"delta": "after-bind-delta"}
            }
        });
        assert!(
            project_event(&app, &runtime, 7, device_id, &post_bind_delta)
                .await
                .map_err(|error| anyhow::anyhow!("{error}"))?,
            "mid-turn delta immediately after binding must project without waiting for TTL"
        );
        let (content, status): (String, String) = mysql
        .fetch_one(
            "SELECT content, status FROM project_chat_messages WHERE message_id = 'bind-cache-msg-1'",
            (),
        )
        .await?;
        assert_eq!(content, "after-bind-delta");
        assert_eq!(status, "streaming");

        // 1. Rust-originated `project_chat:created` broadcasts carrying
        // `unbound_cache_handled: true` (e.g. `response.in_progress` updates)
        // must NOT flush unrelated cached unbound tasks.
        let rust_unrelated_task_id = "bind-cache-rust-unrelated-task";
        let rust_created = json!({
            "event": "response.created",
            "payload": {
                "taskId": rust_unrelated_task_id,
                "deviceId": device_id,
                "eventSeq": 1,
                "data": {}
            }
        });
        assert!(
            !project_event(&app, &runtime, 7, device_id, &rust_created)
                .await
                .map_err(|error| anyhow::anyhow!("{error}"))?
        );
        assert!(
            app.unbound_projection_cache
                .contains_raw_entry(rust_unrelated_task_id)
        );
        let row = load_message_by_id(&app, inserted_id)
            .await
            .map_err(|ack| anyhow::anyhow!("load_message_by_id failed: {ack}"))?
            .expect("inserted binding row");
        let shared = shared_message_payload(
            &message_view_with_actor(&app, 7, &row)
                .await
                .map_err(|ack| anyhow::anyhow!("message_view_with_actor failed: {ack}"))?,
        );
        assert!(
            shared["runtimeAddress"].is_null(),
            "production shared_message_payload strips runtimeAddress"
        );
        let sink = runtime.adapter_emit_sink(Arc::clone(&emitters));
        sink(json!({
            "method": "emit",
            "host_id": "peer-rust-worker-host",
            "namespace": RUNTIME_NAMESPACE,
            "room": project_chat_room("bind-cache-project", Some("bind-cache-issue")),
            "event": PROJECT_CHAT_CREATED_EVENT,
            "unbound_cache_handled": true,
            "data": [shared.clone()]
        }));
        assert!(
            app.unbound_projection_cache
                .contains_raw_entry(rust_unrelated_task_id),
            "Rust-originated project_chat:created updates must not clear unrelated unbound cache entries"
        );

        // 2. Defense-in-depth for legacy Python `project_chat:created` broadcasts
        // (no `unbound_cache_handled` marker) still clears cached unbound entries.
        sink(json!({
            "method": "emit",
            "host_id": "python-worker-host",
            "namespace": RUNTIME_NAMESPACE,
            "room": project_chat_room("bind-cache-project", Some("bind-cache-issue")),
            "event": PROJECT_CHAT_CREATED_EVENT,
            "data": [shared]
        }));
        assert!(
            !app.unbound_projection_cache
                .contains_raw_entry(rust_unrelated_task_id),
            "legacy Python active-agent project_chat:created broadcast must evict cached unbound state"
        );

        // 3. Real cross-replica Redis + MySQL verification when CI provides
        // WEGENT_TEST_REDIS_ADDRESS: Replica A commits a binding while Replica B
        // holds no Pub/Sub subscription and immediately projects the next delta.
        if let Ok(endpoint) = std::env::var("WEGENT_TEST_REDIS_ADDRESS") {
            let address: std::net::SocketAddr = endpoint.parse()?;
            assert!(
                address.ip().is_loopback(),
                "loopback Redis fixture required"
            );
            let redis = brz_redis::RedisService::single(endpoint).await?;
            let replica_a =
                crate::app_test_support::app_with_redis(mysql.clone(), Some(redis.clone()));
            let replica_b =
                crate::app_test_support::app_with_redis(mysql.clone(), Some(redis.clone()));

            let cross_task_id = "bind-cache-cross-replica-task";
            let cross_created = json!({
                "event": "response.created",
                "payload": {
                    "taskId": cross_task_id,
                    "deviceId": device_id,
                    "eventSeq": 1,
                    "data": {}
                }
            });
            assert!(
                !project_event(&replica_b, &runtime, 7, device_id, &cross_created)
                    .await
                    .map_err(|error| anyhow::anyhow!("{error}"))?
            );
            assert_eq!(
                redis_lookup(&redis, 7, device_id, cross_task_id).await,
                RedisUnboundLookup::UnboundHit
            );

            // Replica A commits binding and synchronously writes `"bound"` to Redis.
            insert_message(
                &replica_a,
                &InsertMessage {
                    message_id: "bind-cache-cross-msg-1",
                    client_message_id: "bind-cache-cross-msg-1",
                    project_id: "bind-cache-project",
                    task_id: "bind-cache-issue",
                    sender_type: "agent",
                    sender_id: "bind-cache-agent",
                    sender_name: "Bind Cache Agent",
                    message_type: "agent_chunk",
                    content: "",
                    metadata: json!({"run_status": "running"}),
                    trigger_message_id: "",
                    reply_to_message_id: "",
                    thread_root_message_id: "",
                    agent_id: "bind-cache-agent",
                    runtime_device_id: device_id,
                    runtime_task_id: cross_task_id,
                    runtime_activity_key: "bind-cache-cross-activity-1",
                    status: "streaming",
                },
            )
            .await
            .map_err(|ack| anyhow::anyhow!("cross-replica insert_message failed: {ack}"))?;

            assert_eq!(
                redis_lookup(&redis, 7, device_id, cross_task_id).await,
                RedisUnboundLookup::BoundMarker,
                "Replica A binding commit must synchronously write the Redis bound tombstone"
            );

            // Without any Pub/Sub delivery, Replica B immediately projects the next delta.
            let cross_delta = json!({
                "event": "response.output_text.delta",
                "payload": {
                    "taskId": cross_task_id,
                    "deviceId": device_id,
                    "eventSeq": 2,
                    "data": {"delta": "cross-replica-delta"}
                }
            });
            assert!(
                project_event(&replica_b, &runtime, 7, device_id, &cross_delta)
                    .await
                    .map_err(|error| anyhow::anyhow!("{error}"))?,
                "Replica B must project immediately via shared Redis tombstone without Pub/Sub"
            );
            let (cross_content, cross_status): (String, String) = mysql
                .fetch_one(
                    "SELECT content, status FROM project_chat_messages WHERE message_id = 'bind-cache-cross-msg-1'",
                    (),
                )
                .await?;
            assert_eq!(cross_content, "cross-replica-delta");
            assert_eq!(cross_status, "streaming");
        }
        Ok(())
    }
}
