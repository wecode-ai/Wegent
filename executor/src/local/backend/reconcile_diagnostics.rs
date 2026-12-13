//! Correlate the actual reconciliation timer, admission guard and HTTP phases.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::OwnedMutexGuard;
use tokio::time::Instant;
use uuid::Uuid;

use super::{client::PluginReconcileTrigger, LocalBackendConfig};

#[derive(Clone, Copy)]
pub(super) struct Clock {
    pub instant: Instant,
    at_ms: i64,
    pub elapsed_ms: u64,
}

impl Clock {
    fn after(self, duration: Duration) -> Self {
        Self {
            instant: self.instant + duration,
            at_ms: self.at_ms + duration.as_millis() as i64,
            elapsed_ms: self.elapsed_ms + duration.as_millis() as u64,
        }
    }
}

/// Workers and schedules share a runner-owned clock, including in paused tests.
#[derive(Default)]
pub(super) struct ClockDomain {
    origin: OnceLock<Instant>,
    id: OnceLock<Uuid>,
}

impl ClockDomain {
    pub fn now(&self) -> Clock {
        // Initialize the domain before sampling an event, including concurrent first callers.
        let origin = *self.origin.get_or_init(Instant::now);
        let instant = Instant::now();
        Clock {
            instant,
            at_ms: chrono::Utc::now().timestamp_millis(),
            elapsed_ms: instant
                .checked_duration_since(origin)
                .expect("a runner's monotonic reconciliation clock cannot move backwards")
                .as_millis() as u64,
        }
    }
}

#[derive(Clone)]
struct Context {
    runtime_instance_id: String,
    connection_id: String,
    clock: Arc<ClockDomain>,
}

impl Context {
    fn new(config: &LocalBackendConfig, epoch: u64, clock: Arc<ClockDomain>) -> Self {
        Self {
            runtime_instance_id: config.runtime_instance_id.clone(),
            connection_id: format!("{}-{epoch}", clock.id.get_or_init(Uuid::new_v4)),
            clock,
        }
    }

    fn emit(&self, event: &str, observed: Clock, fields: Value) {
        let mut value = json!({
            "event": event,
            "runtime_instance_id": self.runtime_instance_id,
            "connection_id": self.connection_id,
            "at_ms": observed.at_ms,
            "elapsed_ms": observed.elapsed_ms,
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        crate::logging::write_executor_log_line(&format!(
            "{} plugin_reconcile_diagnostic {value}",
            crate::logging::executor_log_timestamp()
        ));
    }
}

pub(super) enum Admission {
    Started(String, Clock),
    Busy(Clock),
    Unavailable(Clock),
}

pub(super) struct Schedule {
    context: Context,
    id: String,
    period_ms: u64,
    next: Clock,
    tick: u64,
}

impl Schedule {
    pub fn new(
        config: &LocalBackendConfig,
        epoch: u64,
        period: Duration,
        clock: Arc<ClockDomain>,
    ) -> (Self, Clock) {
        let observed = clock.now();
        let period_ms = period.as_millis() as u64;
        let schedule = Self {
            context: Context::new(config, epoch, clock),
            id: Uuid::new_v4().to_string(),
            period_ms,
            next: observed.after(period),
            tick: 0,
        };
        schedule.context.emit(
            "schedule",
            observed,
            json!({
                "schedule_id": schedule.id, "period_ms": period_ms,
                "next_due_ms": schedule.next.at_ms,
                "next_due_elapsed_ms": schedule.next.elapsed_ms,
            }),
        );
        let next = schedule.next;
        (schedule, next)
    }

    pub fn tick(&mut self, observed: Clock, admission: Admission, next_period: Duration) -> Clock {
        let rescheduled = self.context.clock.now();
        self.period_ms = next_period.as_millis() as u64;
        let next = rescheduled.after(next_period);
        self.tick += 1;
        let (outcome, worker_id, admitted) = match admission {
            Admission::Started(id, at) => ("admitted", Some(id), at),
            Admission::Busy(at) => ("busy", None, at),
            Admission::Unavailable(at) => ("unavailable", None, at),
        };
        self.context.emit(
            "tick",
            observed,
            json!({
                "schedule_id": self.id, "tick": self.tick, "period_ms": self.period_ms,
                "due_ms": self.next.at_ms, "due_elapsed_ms": self.next.elapsed_ms,
                "next_due_ms": next.at_ms, "next_due_elapsed_ms": next.elapsed_ms,
                "outcome": outcome, "worker_id": worker_id,
            "admission_at_ms": admitted.at_ms,
            "admission_elapsed_ms": admitted.elapsed_ms,
            }),
        );
        self.next = next;
        next
    }
}

pub(super) struct Worker {
    context: Context,
    id: String,
    admitted: Clock,
    guard: Option<OwnedMutexGuard<()>>,
    released: Option<Clock>,
}

impl Worker {
    pub fn new(
        config: &LocalBackendConfig,
        epoch: u64,
        guard: OwnedMutexGuard<()>,
        clock: Arc<ClockDomain>,
    ) -> Self {
        let admitted = clock.now();
        Self {
            context: Context::new(config, epoch, clock),
            id: Uuid::new_v4().to_string(),
            admitted,
            guard: Some(guard),
            released: None,
        }
    }

    pub fn id(&self) -> String {
        self.id.clone()
    }

    pub fn admitted_clock(&self) -> Clock {
        self.admitted
    }

    pub fn start(&self) {
        self.context.emit(
            "worker_admitted",
            self.admitted,
            json!({ "worker_id": self.id }),
        );
    }

    pub fn sequence(&self, trigger: PluginReconcileTrigger) -> Sequence {
        let sequence = Sequence {
            context: self.context.clone(),
            worker_id: self.id.clone(),
            id: Uuid::new_v4().to_string(),
        };
        sequence.emit("sequence_started", json!({ "trigger": trigger.as_str() }));
        sequence
    }

    // Release under the pending-registration mutex; emit only after leaving it.
    pub fn release(&mut self) {
        drop(self.guard.take());
        self.released = Some(self.context.clock.now());
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let cancelled = self.guard.is_some();
        drop(self.guard.take());
        self.context.emit(
            "worker_released",
            self.released.unwrap_or_else(|| self.context.clock.now()),
            json!({
                "worker_id": self.id, "cancelled": cancelled,
            }),
        );
    }
}

pub(super) struct Sequence {
    context: Context,
    worker_id: String,
    id: String,
}

impl Sequence {
    fn emit(&self, event: &str, fields: Value) {
        let mut value = json!({ "worker_id": self.worker_id, "sequence_id": self.id });
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        self.context.emit(event, self.context.clock.now(), value);
    }

    pub fn phase_started(&self, phase: &str, timeout_ms: u64) -> String {
        let request_id = format!("{}-{phase}", self.id);
        self.emit(
            "phase_started",
            json!({
                "phase": phase, "request_id": request_id, "timeout_ms": timeout_ms,
            }),
        );
        request_id
    }

    pub fn phase_finished(&self, phase: &str, success: bool) {
        self.emit(
            "phase_finished",
            json!({ "phase": phase, "success": success }),
        );
    }
}
