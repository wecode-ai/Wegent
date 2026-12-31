// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use tokio::{
    sync::{broadcast, Notify},
    time::{self, Duration, MissedTickBehavior},
};
use wegent_execution_contracts::ipc::RuntimeWorkHandler;

mod coalescing;

use self::coalescing::PendingEvents;
use super::RUNTIME_EVENT_BUFFER_CAPACITY;
use crate::json_size::encoded_len;

const EVENT_JOURNAL_MAX_EVENTS: usize = 4096;
const EVENT_JOURNAL_MAX_BYTES: usize = 8 * 1024 * 1024;
const EVENT_ENVELOPE_MAX_BYTES: usize = 256 * 1024;
const EVENT_COALESCE_INTERVAL: Duration = Duration::from_millis(16);
const EVENT_METADATA_MAX_CHARS: usize = 256;

pub(super) const BACKEND_STATUS_CHANGED: &str = "executor.backend.status_changed";

#[derive(Clone)]
pub(crate) struct ExecutorEventHub {
    raw_tx: broadcast::Sender<Value>,
    event_tx: broadcast::Sender<Arc<Value>>,
    backend_status_changed: Arc<Notify>,
    state: Arc<Mutex<EventJournal>>,
    started: Arc<AtomicBool>,
    runtime_work_handler: Option<Arc<dyn RuntimeWorkHandler>>,
}

pub(crate) struct ExecutorEventSubscription {
    pub replay: Vec<Arc<Value>>,
    pub receiver: broadcast::Receiver<Arc<Value>>,
    pub resume_after: u64,
}

struct JournalEvent {
    sequence: u64,
    bytes: usize,
    value: Arc<Value>,
}

struct EventJournal {
    events: VecDeque<JournalEvent>,
    bytes: usize,
    dropped_through: u64,
    next_sequence: u64,
}

impl ExecutorEventHub {
    pub fn new(raw_tx: broadcast::Sender<Value>) -> Self {
        let (event_tx, _) = broadcast::channel(RUNTIME_EVENT_BUFFER_CAPACITY);
        Self {
            raw_tx,
            event_tx,
            backend_status_changed: Arc::new(Notify::new()),
            state: Arc::new(Mutex::new(EventJournal::new())),
            started: Arc::new(AtomicBool::new(false)),
            runtime_work_handler: None,
        }
    }

    pub fn with_runtime_work_handler(mut self, handler: Arc<dyn RuntimeWorkHandler>) -> Self {
        self.runtime_work_handler = Some(handler);
        self
    }

    pub fn from_receiver(
        receiver: broadcast::Receiver<Value>,
        handler: Arc<dyn RuntimeWorkHandler>,
    ) -> Self {
        let (raw_tx, _) = broadcast::channel(1);
        let hub = Self::new(raw_tx).with_runtime_work_handler(handler);
        hub.start(receiver);
        hub
    }

    pub fn ensure_started(&self) {
        self.start(self.raw_tx.subscribe());
    }

    pub(crate) fn raw_sender(&self) -> broadcast::Sender<Value> {
        self.raw_tx.clone()
    }

    // Only the latest state matters. Coalesce wakeups outside the bounded
    // task queue so reconnects cannot evict or flush pending task updates.
    pub(super) fn notify_backend_status_changed(&self) {
        self.backend_status_changed.notify_one();
    }

    fn start(&self, mut receiver: broadcast::Receiver<Value>) {
        if self
            .started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }

        let hub = self.clone();
        tokio::spawn(async move {
            let mut pending = PendingEvents::default();
            let mut flush = time::interval(EVENT_COALESCE_INTERVAL);
            flush.set_missed_tick_behavior(MissedTickBehavior::Skip);
            flush.tick().await;
            loop {
                tokio::select! {
                    _ = hub.backend_status_changed.notified() => {
                        // Order live notifications with task events without retaining
                        // stale invalidations in the task replay journal.
                        let sequence = hub.state.lock().expect("executor event journal").take_sequence();
                        let event = event_envelope(json!({"event": BACKEND_STATUS_CHANGED}), sequence);
                        let _ = hub.event_tx.send(Arc::new(event));
                    }
                    _ = flush.tick(), if !pending.is_empty() => {
                        pending.flush(&hub, None);
                    }
                    result = receiver.recv() => match result {
                        Ok(event) => pending.accept(&hub, event),
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            pending.flush(&hub, None);
                            hub.publish(json!({
                                "type": "event",
                                "event": "executor.event_lagged",
                                "payload": {
                                    "skipped": skipped,
                                    "reason": "executor_event_ingress_backpressure",
                                },
                            }));
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            pending.flush(&hub, None);
                            return;
                        }
                    }
                }
            }
        });
    }

    pub fn subscribe_live(&self) -> broadcast::Receiver<Arc<Value>> {
        self.event_tx.subscribe()
    }

    pub fn subscribe_from_now(&self) -> ExecutorEventSubscription {
        let state = self
            .state
            .lock()
            .expect("executor event journal should not be poisoned");
        let receiver = self.event_tx.subscribe();
        ExecutorEventSubscription {
            replay: Vec::new(),
            receiver,
            resume_after: state.latest_sequence(),
        }
    }

    pub fn subscribe_after(&self, after: u64) -> ExecutorEventSubscription {
        self.subscribe_after_internal(after, false)
    }

    pub fn subscribe_for_relay(&self, after: u64) -> ExecutorEventSubscription {
        self.subscribe_after_internal(after, true)
    }

    fn subscribe_after_internal(
        &self,
        after: u64,
        retain_history: bool,
    ) -> ExecutorEventSubscription {
        let mut state = self
            .state
            .lock()
            .expect("executor event journal should not be poisoned");
        let receiver = self.event_tx.subscribe();
        let latest_sequence = state.latest_sequence();
        let history_lost = after > 0 && (after < state.dropped_through || after > latest_sequence);

        // Sequences may skip recovery markers. Seek directly to the retained tail.
        let mut replay = if !history_lost || retain_history {
            let start = state
                .events
                .partition_point(|event| event.sequence <= after);
            state
                .events
                .range(start..)
                .map(|event| Arc::clone(&event.value))
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        // Relay consumers receive the retained history before the recovery marker.
        if history_lost {
            replay.push(Arc::new(state.recovery_event(after)));
        }
        let resume_after = replay
            .last()
            .and_then(|event| event_sequence(event))
            .unwrap_or(after.max(latest_sequence));
        ExecutorEventSubscription {
            replay,
            receiver,
            resume_after,
        }
    }

    fn publish(&self, raw: Value) {
        if let Some(handler) = &self.runtime_work_handler {
            // This is the common entry to the live stream and the replay journal.
            let payload = &raw["payload"];
            let addresses = [
                payload["taskId"].as_str(),
                payload["task_id"].as_str(),
                payload["threadId"].as_str(),
                payload["thread_id"].as_str(),
                payload["data"]["threadId"].as_str(),
            ];
            if addresses.iter().any(Option::is_some)
                && !handler.runtime_event_addresses_are_public(&addresses)
            {
                return;
            }
        }
        let event = {
            let mut state = self
                .state
                .lock()
                .expect("executor event journal should not be poisoned");
            state.append(raw)
        };
        let _ = self.event_tx.send(event);
    }
}

impl EventJournal {
    fn new() -> Self {
        let epoch_millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u128::from(u64::MAX / 1000)) as u64;
        let next_sequence = epoch_millis.saturating_mul(1000).max(1);
        Self {
            events: VecDeque::new(),
            bytes: 0,
            // A new process cannot replay events from an earlier journal.
            dropped_through: next_sequence.saturating_sub(1),
            next_sequence,
        }
    }

    fn append(&mut self, raw: Value) -> Arc<Value> {
        let sequence = self.take_sequence();
        let (event, bytes) = bounded_event_envelope(raw, sequence);
        let event = Arc::new(event);
        self.events.push_back(JournalEvent {
            sequence,
            bytes,
            value: Arc::clone(&event),
        });
        self.bytes = self.bytes.saturating_add(bytes);
        while self.events.len() > EVENT_JOURNAL_MAX_EVENTS || self.bytes > EVENT_JOURNAL_MAX_BYTES {
            let Some(dropped) = self.events.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(dropped.bytes);
            self.dropped_through = dropped.sequence;
        }
        event
    }

    fn recovery_event(&mut self, requested_after: u64) -> Value {
        let oldest_available = self
            .events
            .front()
            .map(|event| event.sequence)
            .unwrap_or(self.next_sequence);
        let latest_sequence = self.latest_sequence();
        event_envelope(
            json!({
                "type": "event",
                "event": "executor.event_lagged",
                "payload": {
                    "skipped": latest_sequence.saturating_sub(requested_after),
                    "reason": "event_history_lost",
                    "requestedAfter": requested_after,
                    "oldestAvailable": oldest_available,
                    "latestSequence": latest_sequence,
                },
            }),
            self.take_sequence(),
        )
    }

    fn latest_sequence(&self) -> u64 {
        self.next_sequence.saturating_sub(1)
    }

    fn take_sequence(&mut self) -> u64 {
        let sequence = self.next_sequence;
        self.next_sequence = self.next_sequence.saturating_add(1);
        sequence
    }
}

fn event_task_id(event: &Value) -> Option<&str> {
    event
        .get("payload")
        .and_then(|payload| payload.get("taskId").or_else(|| payload.get("task_id")))
        .and_then(Value::as_str)
}

pub(crate) fn event_sequence(event: &Value) -> Option<u64> {
    event.get("sequence").and_then(Value::as_u64)
}

fn event_envelope(mut raw: Value, sequence: u64) -> Value {
    let payload = raw
        .get_mut("payload")
        .map(Value::take)
        .unwrap_or_else(|| json!({}));
    let event = raw
        .get("event")
        .and_then(Value::as_str)
        .unwrap_or("executor.unknown");
    let mut envelope = json!({
        "type": "event",
        "protocolVersion": 1,
        "sequence": sequence,
        "emittedAt": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        "event": event,
    });
    envelope["payload"] = payload;
    envelope
}

fn bounded_event_envelope(raw: Value, sequence: u64) -> (Value, usize) {
    let event = event_envelope(raw, sequence);
    let bytes = encoded_len(&event);
    if bytes <= EVENT_ENVELOPE_MAX_BYTES {
        return (event, bytes);
    }

    let original_event = event
        .get("event")
        .and_then(Value::as_str)
        .unwrap_or("executor.unknown")
        .chars()
        .take(EVENT_METADATA_MAX_CHARS)
        .collect::<String>();
    let task_id = event_task_id(&event).map(|task_id| {
        task_id
            .chars()
            .take(EVENT_METADATA_MAX_CHARS)
            .collect::<String>()
    });
    // The original event name and task ID are bounded above, so the replacement
    // fits even when their characters need JSON escaping.
    let replacement = event_envelope(
        json!({
            "type": "event",
            "event": "executor.event_lagged",
            "payload": {
                "skipped": 1,
                "reason": "event_too_large",
                "originalEvent": original_event,
                "originalBytes": bytes,
                "taskId": task_id,
                "latestSequence": sequence,
            },
        }),
        sequence,
    );
    let bytes = encoded_len(&replacement);
    (replacement, bytes)
}

#[cfg(test)]
mod tests {
    use super::{
        event_sequence, EventJournal, ExecutorEventHub, PendingEvents, EVENT_ENVELOPE_MAX_BYTES,
        EVENT_JOURNAL_MAX_EVENTS,
    };
    use serde_json::json;
    use tokio::sync::broadcast;

    fn event_hub() -> ExecutorEventHub {
        let (raw_tx, _) = broadcast::channel(8);
        ExecutorEventHub::new(raw_tx)
    }

    #[tokio::test]
    async fn connection_changes_coalesce_without_displacing_queued_task_events() {
        let (raw_tx, _) = broadcast::channel(1);
        let hub = ExecutorEventHub::new(raw_tx);
        hub.ensure_started();
        let mut live = hub.subscribe_from_now();

        // Fill the ingress queue and signal twice before yielding to the event loop.
        hub.raw_sender()
            .send(json!({"event": "response.completed", "payload": {"taskId": "a"}}))
            .unwrap();
        hub.notify_backend_status_changed();
        hub.notify_backend_status_changed();

        let mut names = Vec::new();
        for _ in 0..2 {
            let event =
                tokio::time::timeout(std::time::Duration::from_secs(1), live.receiver.recv())
                    .await
                    .expect("both task completion and status invalidation must arrive")
                    .unwrap();
            names.push(event["event"].as_str().unwrap().to_owned());
        }
        names.sort();
        assert_eq!(names, [super::BACKEND_STATUS_CHANGED, "response.completed"]);
        assert!(live.receiver.is_empty());
        let replay = hub.subscribe_after(live.resume_after).replay;
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0]["event"], "response.completed");
    }

    struct PublicEventAddresses;

    impl wegent_execution_contracts::ipc::RuntimeWorkHandler for PublicEventAddresses {
        fn handle_runtime_rpc(
            &self,
            _payload: serde_json::Value,
        ) -> wegent_execution_contracts::ipc::BoxFuture<
            '_,
            Result<serde_json::Value, wegent_execution_contracts::ipc::AppIpcError>,
        > {
            unreachable!("the event hub never dispatches RPC")
        }

        fn runtime_event_addresses_are_public(&self, addresses: &[Option<&str>]) -> bool {
            addresses.iter().flatten().all(|id| {
                !matches!(
                    *id,
                    "restored-task" | "restored-thread" | "ownership-unavailable"
                )
            })
        }
    }

    #[tokio::test]
    async fn scoped_task_events_never_enter_live_or_relay_replay() {
        let hub = event_hub().with_runtime_work_handler(std::sync::Arc::new(PublicEventAddresses));
        hub.ensure_started();
        let mut live = hub.subscribe_from_now();
        for payload in [
            json!({"taskId":"restored-task", "data":"account transcript"}),
            json!({"task_id":"restored-thread"}),
            json!({"taskId":"public-task", "threadId":"restored-thread"}),
            json!({"taskId":"public-task", "data":{"threadId":"restored-thread"}}),
            json!({"taskId":"ownership-unavailable"}),
        ] {
            hub.raw_sender()
                .send(json!({"event":"response.completed", "payload":payload}))
                .unwrap();
        }
        hub.raw_sender()
            .send(json!({"event":"runtime.work.changed", "payload":{"taskId":"public-task"}}))
            .unwrap();
        hub.raw_sender()
            .send(json!({"event":"executor.ready", "payload":{}}))
            .unwrap();
        let first = tokio::time::timeout(std::time::Duration::from_secs(2), live.receiver.recv())
            .await
            .unwrap()
            .unwrap();
        let second = tokio::time::timeout(std::time::Duration::from_secs(2), live.receiver.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first["payload"]["taskId"], "public-task");
        assert_eq!(second["event"], "executor.ready");
        assert_eq!(
            hub.subscribe_for_relay(live.resume_after).replay,
            vec![first.clone(), second.clone()]
        );
        assert_eq!(
            hub.subscribe_after(live.resume_after).replay,
            vec![first, second]
        );
    }

    #[test]
    fn a_new_journal_reports_old_cursors_even_before_its_first_event() {
        for has_event in [false, true] {
            let hub = event_hub();
            let boundary = hub.subscribe_from_now().resume_after;
            let old_cursor = boundary.checked_sub(1).unwrap();
            assert!(old_cursor > 0);
            if has_event {
                hub.publish(json!({"event":"response.created","payload":{}}));
            }
            let latest = hub.subscribe_from_now().resume_after;

            let subscription = hub.subscribe_after(old_cursor);

            assert_eq!(subscription.replay.len(), 1);
            let recovery = &subscription.replay[0];
            assert_eq!(recovery["event"], "executor.event_lagged");
            assert_eq!(recovery["payload"]["reason"], "event_history_lost");
            assert_eq!(recovery["payload"]["requestedAfter"], old_cursor);
            assert_eq!(recovery["payload"]["latestSequence"], latest);
            assert!(subscription.resume_after > latest);
            assert!(hub
                .subscribe_after(subscription.resume_after)
                .replay
                .is_empty());
        }
    }

    #[test]
    fn zero_and_the_from_now_boundary_can_subscribe_without_false_history_loss() {
        let hub = event_hub();
        let from_now = hub.subscribe_from_now();
        assert!(hub.subscribe_after(0).replay.is_empty());
        assert!(hub.subscribe_after(from_now.resume_after).replay.is_empty());

        hub.publish(json!({"event":"response.created","payload":{}}));

        for cursor in [0, from_now.resume_after] {
            let resumed = hub.subscribe_after(cursor);
            assert_eq!(resumed.replay.len(), 1);
            assert_eq!(resumed.replay[0]["event"], "response.created");
            assert!(resumed.resume_after > from_now.resume_after);
            assert!(hub.subscribe_after(resumed.resume_after).replay.is_empty());
        }
    }

    #[test]
    fn retained_events_replay_only_after_the_same_journal_cursor() {
        let hub = event_hub();
        hub.publish(json!({"event":"response.created","payload":{}}));
        let first = hub.subscribe_from_now().resume_after;
        hub.publish(json!({"event":"response.completed","payload":{}}));

        let resumed = hub.subscribe_after(first);

        assert_eq!(resumed.replay.len(), 1);
        assert_eq!(resumed.replay[0]["event"], "response.completed");
        assert_eq!(resumed.resume_after, first + 1);
    }

    #[test]
    fn a_truncated_journal_preserves_its_exact_replay_boundary() {
        let hub = event_hub();
        let initial_boundary = hub.subscribe_from_now().resume_after;
        for _ in 0..=EVENT_JOURNAL_MAX_EVENTS {
            hub.publish(json!({"event":"response.created","payload":{}}));
        }
        let first_dropped = initial_boundary + 1;

        let retained = hub.subscribe_after(first_dropped);

        assert_eq!(retained.replay.len(), EVENT_JOURNAL_MAX_EVENTS);
        assert!(retained
            .replay
            .iter()
            .all(|event| event["event"] == "response.created"));
        assert_eq!(event_sequence(&retained.replay[0]), Some(first_dropped + 1));
        let lost = hub.subscribe_after(initial_boundary);
        assert_eq!(lost.replay.len(), 1);
        assert_eq!(lost.replay[0]["event"], "executor.event_lagged");
        assert_eq!(lost.replay[0]["payload"]["reason"], "event_history_lost");
    }

    #[test]
    fn journal_bounds_events_and_reports_history_loss() {
        let mut journal = EventJournal::new();
        let first =
            journal.append(json!({"event": "response.created", "payload": {"data":"\0\n🙂"}}));
        assert_eq!(
            journal.bytes,
            serde_json::to_vec(first.as_ref()).unwrap().len()
        );
        let first_sequence = event_sequence(&first).unwrap();
        for index in 0..EVENT_JOURNAL_MAX_EVENTS {
            journal.append(json!({
                "event": "response.output_text.delta",
                "payload": {"data": {"delta": index.to_string()}},
            }));
        }

        let recovery = journal.recovery_event(first_sequence.saturating_sub(1));

        assert_eq!(journal.dropped_through, first_sequence);
        assert_eq!(recovery["event"], "executor.event_lagged");
        assert_eq!(recovery["payload"]["reason"], "event_history_lost");
        assert!(event_sequence(&recovery).unwrap() > first_sequence);
    }

    #[test]
    fn oversized_event_becomes_a_bounded_lag_event() {
        let mut journal = EventJournal::new();
        let event = journal.append(json!({
            "event": "response.block.updated",
            "payload": {
                "taskId": "task-1",
                "data": {"content": "x".repeat(EVENT_ENVELOPE_MAX_BYTES)}
            },
        }));

        assert_eq!(event["event"], "executor.event_lagged");
        assert_eq!(event["payload"]["skipped"], 1);
        assert_eq!(event["payload"]["reason"], "event_too_large");
        assert_eq!(event["payload"]["taskId"], "task-1");
        assert_eq!(journal.events.len(), 1);
        assert_eq!(
            journal.bytes,
            serde_json::to_vec(event.as_ref()).unwrap().len()
        );
    }

    #[test]
    fn oversized_event_metadata_cannot_overflow_the_replacement() {
        let mut journal = EventJournal::new();
        let event = journal.append(json!({
            "event": "\0".repeat(EVENT_ENVELOPE_MAX_BYTES),
            "payload": {
                "taskId": "\0".repeat(EVENT_ENVELOPE_MAX_BYTES),
                "data": {"content": "x".repeat(EVENT_ENVELOPE_MAX_BYTES)}
            },
        }));

        assert_eq!(event["event"], "executor.event_lagged");
        assert!(
            serde_json::to_vec(event.as_ref()).unwrap().len() <= EVENT_ENVELOPE_MAX_BYTES,
            "replacement event must respect the downstream envelope limit"
        );
    }

    #[test]
    fn a_task_boundary_keeps_the_first_seen_order_of_remaining_updates() {
        let hub = event_hub();
        let mut pending = PendingEvents::default();
        let update = |task, block, value| {
            json!({
                "event": "response.block.updated",
                "payload": {"taskId": task, "data": {"block_id": block, "updates": {"content": value}}}
            })
        };
        for event in [
            update("a", "1", "old"),
            update("b", "1", "b1"),
            update("a", "2", "a2"),
            update("c", "1", "c1"),
            update("a", "1", "a1"),
            update("b", "2", "b2"),
            json!({"event":"response.completed", "payload":{"taskId":"a"}}),
            update("a", "1", "new"),
        ] {
            pending.accept(&hub, event);
        }
        assert_eq!(hub.subscribe_after(0).replay.len(), 3);
        pending.flush(&hub, None);
        let replay = hub.subscribe_after(0).replay;
        let order = replay
            .iter()
            .map(|event| {
                event["payload"]["data"]["updates"]["content"]
                    .as_str()
                    .unwrap_or_else(|| event["event"].as_str().unwrap())
            })
            .collect::<Vec<_>>();
        assert_eq!(
            order,
            ["a1", "a2", "response.completed", "b1", "c1", "b2", "new"]
        );
    }

    #[tokio::test]
    async fn latest_block_update_is_flushed_before_terminal_event() {
        let (raw_tx, _) = broadcast::channel(8);
        let hub = ExecutorEventHub::new(raw_tx.clone());
        hub.ensure_started();
        let mut events = hub.subscribe_live();
        for content in ["first", "second"] {
            raw_tx
                .send(json!({
                    "event": "response.block.updated",
                    "payload": {
                        "taskId": "task-1",
                        "subtaskId": "turn-1",
                        "data": {
                            "block_id": "block-1",
                            "updates": {"content": content}
                        }
                    }
                }))
                .unwrap();
        }
        raw_tx
            .send(json!({
                "event": "response.completed",
                "payload": {"taskId": "task-1", "subtaskId": "turn-1"}
            }))
            .unwrap();

        let update = events.recv().await.unwrap();
        let terminal = events.recv().await.unwrap();

        assert_eq!(update["payload"]["data"]["updates"]["content"], "second");
        assert_eq!(terminal["event"], "response.completed");
        assert!(event_sequence(&terminal).unwrap() > event_sequence(&update).unwrap());
    }

    #[tokio::test]
    async fn block_content_deltas_are_concatenated_before_flush() {
        let (raw_tx, _) = broadcast::channel(8);
        let hub = ExecutorEventHub::new(raw_tx.clone());
        hub.ensure_started();
        let mut events = hub.subscribe_live();
        for content_delta in ["first", "second"] {
            raw_tx
                .send(json!({
                    "event": "response.block.updated",
                    "payload": {
                        "taskId": "task-1",
                        "subtaskId": "turn-1",
                        "data": {
                            "block_id": "block-1",
                            "updates": {
                                "content_delta": content_delta,
                                "status": "streaming"
                            }
                        }
                    }
                }))
                .unwrap();
        }
        raw_tx
            .send(json!({
                "event": "response.completed",
                "payload": {"taskId": "task-1", "subtaskId": "turn-1"}
            }))
            .unwrap();

        let update = events.recv().await.unwrap();
        let terminal = events.recv().await.unwrap();

        assert_eq!(
            update["payload"]["data"]["updates"]["content_delta"],
            "firstsecond"
        );
        assert_eq!(terminal["event"], "response.completed");
    }

    #[tokio::test]
    async fn terminal_block_status_preserves_pending_content_delta() {
        let (raw_tx, _) = broadcast::channel(8);
        let hub = ExecutorEventHub::new(raw_tx.clone());
        hub.ensure_started();
        let mut events = hub.subscribe_live();
        raw_tx
            .send(json!({
                "event": "response.block.updated",
                "payload": {
                    "taskId": "task-1",
                    "subtaskId": "turn-1",
                    "data": {
                        "block_id": "block-1",
                        "updates": {
                            "content_delta": "last chunk",
                            "status": "streaming"
                        }
                    }
                }
            }))
            .unwrap();
        raw_tx
            .send(json!({
                "event": "response.block.updated",
                "payload": {
                    "taskId": "task-1",
                    "subtaskId": "turn-1",
                    "data": {
                        "block_id": "block-1",
                        "updates": {"status": "done"}
                    }
                }
            }))
            .unwrap();
        raw_tx
            .send(json!({
                "event": "response.completed",
                "payload": {"taskId": "task-1", "subtaskId": "turn-1"}
            }))
            .unwrap();

        let update = events.recv().await.unwrap();

        assert_eq!(
            update["payload"]["data"]["updates"]["content_delta"],
            "last chunk"
        );
        assert_eq!(update["payload"]["data"]["updates"]["status"], "done");
    }

    #[tokio::test]
    async fn terminal_output_deltas_survive_coalescing_and_status_updates() {
        let (raw_tx, _) = broadcast::channel(8);
        let hub = ExecutorEventHub::new(raw_tx.clone());
        hub.ensure_started();
        let mut events = hub.subscribe_live();
        for updates in [
            json!({"tool_output_delta": "tick-5\n", "status": "streaming"}),
            json!({"tool_output_delta": "tick-6\n", "status": "streaming"}),
            json!({"tool_output_delta": "tick-7\n", "status": "streaming"}),
            json!({"status": "done"}),
        ] {
            raw_tx
                .send(json!({
                    "event": "response.block.updated",
                    "payload": {"taskId": "task-1", "subtaskId": "turn-1",
                        "data": {"block_id": "command-1", "updates": updates}}
                }))
                .unwrap();
        }
        raw_tx
            .send(json!({
                "event": "response.completed", "payload": {"taskId": "task-1"}
            }))
            .unwrap();

        let update = events.recv().await.unwrap();
        let terminal = events.recv().await.unwrap();

        assert_eq!(
            update["payload"]["data"]["updates"]["tool_output_delta"],
            "tick-5\ntick-6\ntick-7\n"
        );
        assert_eq!(update["payload"]["data"]["updates"]["status"], "done");
        assert_eq!(terminal["event"], "response.completed");
    }

    #[tokio::test]
    async fn output_snapshot_and_delta_boundaries_keep_their_original_order() {
        for (first, second) in [
            (
                json!({"tool_output_delta": "tick-6\n"}),
                json!({"tool_output": "snapshot\n"}),
            ),
            (
                json!({"tool_output": "snapshot\n"}),
                json!({"tool_output_delta": "tick-6\n"}),
            ),
            (
                json!({"content_delta": "live"}),
                json!({"content": "snapshot"}),
            ),
            (
                json!({"content": "snapshot"}),
                json!({"content_delta": "live"}),
            ),
            (
                json!({"render_payload": {"first": true}}),
                json!({"render_payload": {"second": true}}),
            ),
            (
                json!({"tool_output_delta": "live"}),
                json!({"tool_output_delta": null}),
            ),
        ] {
            let (raw_tx, _) = broadcast::channel(8);
            let hub = ExecutorEventHub::new(raw_tx.clone());
            hub.ensure_started();
            let mut events = hub.subscribe_live();
            for updates in [&first, &second] {
                raw_tx
                    .send(json!({
                        "event": "response.block.updated",
                        "payload": {"taskId": "task-1", "subtaskId": "turn-1",
                            "data": {"block_id": "command-1", "updates": updates}}
                    }))
                    .unwrap();
            }
            raw_tx
                .send(json!({
                    "event": "response.completed", "payload": {"taskId": "task-1"}
                }))
                .unwrap();

            let first_event = events.recv().await.unwrap();
            let second_event = events.recv().await.unwrap();

            assert_eq!(first_event["payload"]["data"]["updates"], first);
            assert_eq!(second_event["payload"]["data"]["updates"], second);
            assert!(event_sequence(&first_event).unwrap() < event_sequence(&second_event).unwrap());
        }
    }
}
