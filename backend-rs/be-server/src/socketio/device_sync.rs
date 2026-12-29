// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Registration-time device follow-up work.
//!
//! Source: `app/api/ws/device_namespace.py::
//! _sync_global_capabilities_to_registered_device` (`register` ACK first, then
//! a best-effort background sync). The source schedules it on the event loop;
//! this module runs it on one long-lived bounded worker started with the
//! Socket.IO service, so a registration never spawns detached work.
//!
//! Registration dispatch mirrors `AsyncPubSubManager.emit`: the adapter message
//! is published while the local `EventEmitter` waits for the executor's ACK.
//! Deferred history jobs can originate on any Backend process and use the
//! process-owned Redis RPC waiter to receive the socket owner's remote ACK.

use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::collections::{HashMap, hash_map::Entry};
use std::sync::Arc;
use std::time::Duration;

use brz_socket_io::{AckError, EmitterError, SocketError};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::device_identity::{DeviceBinding, DeviceKindRow};
use crate::json_compat::python_json_value;
use crate::shutdown_state::ShutdownState;
use wegent_plugin_runtime::PluginState;
use wegent_plugin_runtime::{
    CapabilityDispatch, DispatchOutcome, PluginPreparation, has_pending_removals,
    prepare_plugins_for_registered_device, prepare_plugins_for_registered_device_bound,
    record_registration_sync_result, sync_registration_capabilities,
    sync_registration_capabilities_bound,
};

use super::runtime::{CallbackIds, DeviceJob, SocketEmitters};

/// `SYNC_EVENT`.
const SYNC_EVENT: &str = "device:sync_capabilities";
/// `SYNC_NAMESPACE`.
const SYNC_NAMESPACE: &str = "/local-executor";

/// The worker loop. Runs until the queue closes or the process shuts down.
pub(crate) async fn run_worker(
    jobs: mpsc::Receiver<DeviceJob>,
    plugins: Arc<PluginState>,
    shutdown: Arc<ShutdownState>,
    emitters: Arc<SocketEmitters>,
    callbacks: Arc<CallbackIds>,
) {
    run_jobs(jobs, plugins, shutdown, emitters, callbacks).await;
}

/// The heartbeat's `sync_pending_plugin_removals` drain.
///
/// Source `device_namespace.py:2191` schedules it with
/// `_schedule_background_task`, independently of the registration capability
/// sync scheduled at `:1815`; a registration parked on the device's remote ACK
/// must not delay its `plugin_device_installations` scan. The dedicated queue
/// keeps the two classes independent. Repeated heartbeats for an owned device
/// merge into one follow-up while its existing removal ACK is being persisted.
pub(crate) async fn run_plugin_removal_worker(
    jobs: mpsc::Receiver<DeviceJob>,
    plugins: Arc<PluginState>,
    shutdown: Arc<ShutdownState>,
    emitters: Arc<SocketEmitters>,
    callbacks: Arc<CallbackIds>,
) {
    run_jobs(jobs, plugins, shutdown, emitters, callbacks).await;
}

/// The most jobs one queue keeps in flight at once. A registration sync can
/// wait out the source's 120 s callback deadline, so independent devices must
/// not queue behind it; the bound keeps the worker's memory and shutdown
/// latency finite.
const MAX_IN_FLIGHT_JOBS: usize = 64;

/// One job consumer. Each queue carries one job class with bounded admission.
async fn run_jobs(
    jobs: mpsc::Receiver<DeviceJob>,
    plugins: Arc<PluginState>,
    shutdown: Arc<ShutdownState>,
    emitters: Arc<SocketEmitters>,
    callbacks: Arc<CallbackIds>,
) {
    run_job_queue(jobs, shutdown.clone(), move |job| {
        let plugins = plugins.clone();
        let shutdown = shutdown.clone();
        let emitters = Arc::clone(&emitters);
        let callbacks = Arc::clone(&callbacks);
        async move {
            match job {
                DeviceJob::RegisterSync { user_id, device_id } => {
                    reconcile_device_capabilities(
                        &plugins, &shutdown, &emitters, &callbacks, user_id, device_id, None,
                    )
                    .await;
                }
                DeviceJob::BuiltinHistoryReady {
                    user_id,
                    record_id,
                    device_id,
                } => {
                    if let Some(binding) =
                        history_ready_binding(&plugins.mysql, user_id, record_id, &device_id).await
                    {
                        reconcile_device_capabilities(
                            &plugins,
                            &shutdown,
                            &emitters,
                            &callbacks,
                            user_id,
                            device_id,
                            Some(binding),
                        )
                        .await;
                    }
                }
                DeviceJob::PluginRemoval { user_id, device_id } => {
                    if has_pending_removals(&plugins, user_id, &device_id).await {
                        // The authoritative snapshot removes inactive plugins and records
                        // the device's acknowledgement using the existing sync protocol.
                        reconcile_device_capabilities(
                            &plugins, &shutdown, &emitters, &callbacks, user_id, device_id, None,
                        )
                        .await;
                    }
                }
            }
        }
    })
    .await;
}

async fn history_ready_binding(
    mysql: &MysqlService,
    user_id: i64,
    record_id: i64,
    device_id: &str,
) -> Option<DeviceBinding> {
    let row: Option<DeviceKindRow> = match mysql.fetch_optional(
        "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds WHERE id=? AND user_id=? AND kind='Device' AND namespace='default' AND is_active=true",
        (record_id, user_id),
    ).await {
        Ok(row) => row,
        Err(error) => {
            tracing::warn!(%error, user_id, record_id, "deferred builtin device binding read failed");
            return None;
        }
    };
    row.as_ref()
        .and_then(|row| DeviceBinding::from_owned_record(user_id, row))
        .filter(|binding| binding.is_cloud() && binding.canonical_id() == device_id)
}

async fn run_job_queue<F, J>(
    mut jobs: mpsc::Receiver<DeviceJob>,
    shutdown: Arc<ShutdownState>,
    run_job: F,
) where
    F: Fn(DeviceJob) -> J,
    J: Future<Output = ()> + Send + 'static,
{
    let mut in_flight: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
    // Only active removal jobs have entries. A dirty bit retains at most one
    // heartbeat while the full handler (including ACK persistence) is running.
    let mut removals = HashMap::<(i64, String), bool>::new();
    let mut removal_tasks = HashMap::<tokio::task::Id, (i64, String)>::new();
    loop {
        let job = tokio::select! {
            // A full set must not pull another item: the receive branch stays
            // disabled until a task finishes, so the completion and shutdown
            // branches are always reachable.
            job = jobs.recv(), if in_flight.len() < MAX_IN_FLIGHT_JOBS => job,
            finished = in_flight.join_next_with_id(), if !in_flight.is_empty() => {
                let task_id = match finished {
                    Some(Ok((id, ()))) => id,
                    Some(Err(error)) => {
                        if !error.is_cancelled() {
                            tracing::warn!(%error, "device background job failed");
                        }
                        error.id()
                    }
                    None => continue,
                };
                let Some((user_id, device_id)) = removal_tasks.remove(&task_id) else {
                    continue;
                };
                if removals.remove(&(user_id, device_id.clone())) != Some(true) {
                    continue;
                }
                // Replay the pending-removal lookup, rather than a captured
                // snapshot, so a new uninstall observed during the receipt
                // cannot be dropped. Panics release their key here as well.
                Some(DeviceJob::PluginRemoval { user_id, device_id })
            }
            () = shutdown.wait() => {
                in_flight.shutdown().await;
                return;
            }
        };
        let Some(job) = job else {
            in_flight.shutdown().await;
            return;
        };
        if shutdown.is_terminating() {
            in_flight.shutdown().await;
            return;
        }
        let removal_key = if let DeviceJob::PluginRemoval { user_id, device_id } = &job {
            let key = (*user_id, device_id.clone());
            match removals.entry(key.clone()) {
                Entry::Occupied(mut active) => {
                    *active.get_mut() = true;
                    continue;
                }
                Entry::Vacant(active) => {
                    active.insert(false);
                }
            }
            Some(key)
        } else {
            None
        };
        let task = in_flight.spawn(run_job(job));
        if let Some(key) = removal_key {
            removal_tasks.insert(task.id(), key);
        }
    }
}

/// Reconcile a newly registered device or one with a persisted plugin removal.
async fn reconcile_device_capabilities(
    plugins: &PluginState,
    shutdown: &ShutdownState,
    emitters: &SocketEmitters,
    callbacks: &CallbackIds,
    user_id: i64,
    device_id: String,
    binding: Option<DeviceBinding>,
) {
    if shutdown.is_shutting_down() {
        return;
    }
    let preparation = match binding.as_ref() {
        Some(binding) => {
            prepare_plugins_for_registered_device_bound(plugins, user_id, binding).await
        }
        None => prepare_plugins_for_registered_device(plugins, user_id, &device_id).await,
    };
    let include_plugins = match preparation {
        PluginPreparation::Ready => true,
        PluginPreparation::Deferred => {
            if let Some(binding) = binding.as_ref() {
                if let Err(error) = plugins.builtin_history.request(
                    user_id,
                    binding.record_id(),
                    binding.canonical_id(),
                ) {
                    tracing::warn!(%error, user_id, device_id, "deferred builtin device could not be readmitted");
                }
                return;
            }
            false
        }
        PluginPreparation::Failed => return,
    };
    let result = match binding.as_ref() {
        Some(binding) => {
            sync_registration_capabilities_bound(
                plugins,
                user_id,
                binding,
                include_plugins,
                &BoundDispatch {
                    plugins,
                    shutdown,
                    user_id,
                },
            )
            .await
        }
        None => {
            sync_registration_capabilities(
                plugins,
                user_id,
                &device_id,
                include_plugins,
                &LocalDispatch {
                    redis: plugins.redis.as_ref(),
                    shutdown,
                    emitters,
                    callbacks,
                },
            )
            .await
        }
    };
    let Some(result) = result else {
        return;
    };
    if !result.success {
        tracing::warn!(
            user_id,
            device_id,
            acknowledged = result.acknowledged,
            executor_version = result.executor_version.as_deref(),
            device_type = result
                .device_binding
                .as_ref()
                .map(|binding| binding.runtime_identity().device_type.value()),
            versioned_plugin_sync = result.desired_plugin_snapshot.is_some(),
            error = result.error,
            "device capability reconciliation failed"
        );
    }
    if include_plugins && !shutdown.is_shutting_down() {
        record_registration_sync_result(plugins, user_id, &result).await;
    }
}

/// Deferred history work may run on a different process than the socket owner.
/// Register the Redis callback waiter before publishing its capability request.
struct BoundDispatch<'a> {
    plugins: &'a PluginState,
    shutdown: &'a ShutdownState,
    user_id: i64,
}

#[cfg(test)]
pub(crate) async fn dispatch_bound_for_test(
    state: &crate::AppState,
    socket_id: &str,
    payload: &Value,
) -> DispatchOutcome {
    BoundDispatch {
        plugins: state.plugins(),
        shutdown: &state.shutdown,
        user_id: 7,
    }
    .dispatch(socket_id, payload, Duration::from_secs(3))
    .await
}

#[async_trait::async_trait]
impl CapabilityDispatch for BoundDispatch<'_> {
    async fn dispatch(
        &self,
        socket_id: &str,
        payload: &Value,
        timeout: Duration,
    ) -> DispatchOutcome {
        let deadline = tokio::time::Instant::now() + timeout;
        tokio::select! {
            result = wegent_runtime_work::call_socketio_event(
                crate::runtime_work::transport(
                    self.plugins.redis.as_ref(),
                    &self.plugins.socketio_rpc,
                    self.plugins.socketio_redis.as_ref(),
                ),
                self.user_id,
                socket_id,
                SYNC_NAMESPACE,
                SYNC_EVENT,
                payload.clone(),
                timeout,
            ) => match result {
                Ok(ack) => DispatchOutcome::Ack(Value::Array(vec![ack])),
                Err(wegent_runtime_work::RuntimeCallError::Unavailable(_)) => {
                    DispatchOutcome::Failure("Socket.IO Redis adapter is unavailable")
                }
                Err(wegent_runtime_work::RuntimeCallError::Decode) => {
                    DispatchOutcome::Failure("connection closed")
                }
                Err(wegent_runtime_work::RuntimeCallError::Timeout | wegent_runtime_work::RuntimeCallError::Closed) => {
                    DispatchOutcome::Failure("")
                }
            },
            ended = wait_for_deadline(deadline, self.shutdown) => match ended {
                DeadlineWait::Expired => DispatchOutcome::Failure(""),
                DeadlineWait::Cancelled => DispatchOutcome::Cancelled,
            },
        }
    }
}

/// The registration path's local socket plus adapter publish.
struct LocalDispatch<'a> {
    redis: Option<&'a RedisService>,
    shutdown: &'a ShutdownState,
    emitters: &'a SocketEmitters,
    callbacks: &'a CallbackIds,
}

#[async_trait::async_trait]
impl CapabilityDispatch for LocalDispatch<'_> {
    async fn dispatch(
        &self,
        socket_id: &str,
        payload: &Value,
        timeout: Duration,
    ) -> DispatchOutcome {
        let callback_id = self.callbacks.next(socket_id);
        if !publish_sync_call(self.redis, socket_id, callback_id, payload).await {
            return DispatchOutcome::Failure("Socket.IO Redis adapter is unavailable");
        }
        // `sio.call(..., timeout=120)` starts its callback waiter before the
        // emit and keeps it until the configured deadline, even when the
        // socket is already closed or this process has no local receiver.
        let deadline = tokio::time::Instant::now() + timeout;
        // The adapter frame above is the only send when the client has already
        // left: the source has no local receiver, so nothing is delivered to
        // the socket and the call merely awaits its remote callback.
        if !self.emitters.has_local_executor_socket(socket_id) {
            return match wait_for_deadline(deadline, self.shutdown).await {
                DeadlineWait::Expired => DispatchOutcome::Failure(""),
                DeadlineWait::Cancelled => DispatchOutcome::Cancelled,
            };
        }
        match self
            .emitters
            .call_sync_capabilities(socket_id, payload, timeout)
            .await
        {
            Ok(args) => DispatchOutcome::Ack(args),
            // socketioxide reports `Timeout`/`SocketClosed` immediately when
            // the waiter disappears; the source still waits out its deadline.
            Err(error) if missing_ack(&error) => {
                match wait_for_deadline(deadline, self.shutdown).await {
                    // A real expiry keeps the source's failure/persistence.
                    DeadlineWait::Expired => DispatchOutcome::Failure(emitter_error_text(&error)),
                    // Shutdown cancels the pending call: the source never
                    // produces a result, so nothing may be persisted.
                    DeadlineWait::Cancelled => DispatchOutcome::Cancelled,
                }
            }
            Err(error) => DispatchOutcome::Failure(emitter_error_text(&error)),
        }
    }
}

/// Why the pending callback wait ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeadlineWait {
    /// The source's configured ACK timeout expired.
    Expired,
    /// The process began shutting down; the source's task was cancelled.
    Cancelled,
}

/// An ACK result that means the source would keep waiting rather than fail
/// immediately: a closed socket or a missing local ACK waiter.
fn missing_ack(error: &EmitterError) -> bool {
    matches!(
        error,
        EmitterError::Ack(AckError::Timeout)
            | EmitterError::Ack(AckError::Socket(SocketError::Closed))
    )
}

/// Wait out the source's ACK deadline, polling the shutdown flag at most once
/// per second so a graceful stop is not blocked for the full timeout.
async fn wait_for_deadline(
    deadline: tokio::time::Instant,
    shutdown: &ShutdownState,
) -> DeadlineWait {
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return DeadlineWait::Expired;
        }
        if shutdown.is_terminating() {
            return DeadlineWait::Cancelled;
        }
        let step = (deadline - now).min(Duration::from_secs(1));
        tokio::time::sleep(step).await;
    }
}

/// `AsyncPubSubManager.emit`'s Redis half for one `sio.call`.
async fn publish_sync_call(
    optional_redis: Option<&RedisService>,
    socket_id: &str,
    callback_id: u64,
    payload: &Value,
) -> bool {
    let Some(redis) = optional_redis else {
        return false;
    };
    use brz_redis::Redis as _;
    let data = python_json_value(&Value::Array(vec![payload.clone()]));
    let message = crate::socketio_emit::emit_message_after_local_dispatch(
        SYNC_EVENT,
        &data,
        SYNC_NAMESPACE,
        socket_id,
        callback_id,
    );
    match redis
        .publish(crate::socketio_emit::SOCKETIO_CHANNEL, message)
        .await
    {
        Ok(_) => true,
        Err(error) => {
            tracing::error!(%error, "registration capability adapter publish failed");
            false
        }
    }
}

/// `str(exc)` for the mapped dispatch failure, matching the Redis-RPC path.
///
/// A socket that closed while the capability sync was still pending has no
/// recorded Source exception text: the recording's loaded
/// `plugin_device_installations.error_message` is the empty string and the
/// failure UPDATE omits the column, which only happens when SQLAlchemy's dirty
/// flush sees an assigned value equal to the loaded one. The inference is
/// therefore that Source's `str(exc)` for that disconnect was empty, not a
/// directly observed value. Only [`SocketError::Closed`] takes that mapping;
/// every other acknowledgement error keeps its current text.
fn emitter_error_text(error: &EmitterError) -> &'static str {
    match error {
        EmitterError::Ack(brz_socket_io::AckError::Timeout) => "",
        EmitterError::Ack(brz_socket_io::AckError::Socket(brz_socket_io::SocketError::Closed)) => {
            ""
        }
        EmitterError::Namespace(_) => "namespace is unavailable",
        EmitterError::InvalidTimeout => "invalid timeout",
        EmitterError::Broadcast(_) | EmitterError::Publish(_) => {
            "Socket.IO Redis adapter is unavailable"
        }
        EmitterError::Ack(_) => "connection closed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A successful device ACK can still be waiting for its installation
    /// lease. A duplicate heartbeat must not fence that receipt with a newer
    /// complete snapshot before the first job commits it.
    #[tokio::test]
    async fn removal_heartbeats_wait_for_the_receipt_and_coalesce_wakeups() {
        use std::sync::Mutex;
        use tokio::sync::Notify;
        use wegent_plugin_runtime::test_support::plugin_sync_protocol::{
            advance_plugin_snapshot_watermark, plugin_snapshot_watermark,
        };

        let document = Arc::new(Mutex::new(serde_json::json!({})));
        let receipt = Arc::new(Notify::new());
        let (started, mut starts) = mpsc::unbounded_channel();
        let (queued, jobs) = mpsc::channel(16);
        let worker = tokio::spawn(run_job_queue(jobs, Arc::default(), {
            let document = Arc::clone(&document);
            let receipt = Arc::clone(&receipt);
            move |job| {
                let document = Arc::clone(&document);
                let receipt = Arc::clone(&receipt);
                let started = started.clone();
                async move {
                    let DeviceJob::PluginRemoval { user_id, device_id } = job else {
                        panic!("the fixture only schedules removal jobs");
                    };
                    let generation = {
                        let mut document = document.lock().unwrap();
                        let generation = plugin_snapshot_watermark(&document, &device_id, 79) + 1;
                        advance_plugin_snapshot_watermark(
                            &mut document,
                            &device_id,
                            generation,
                            true,
                            &[],
                        );
                        generation
                    };
                    started
                        .send((user_id, device_id.clone(), generation))
                        .unwrap();
                    if device_id == "cloud-a" && generation == 1 {
                        receipt.notified().await;
                        assert_eq!(
                            plugin_snapshot_watermark(&document.lock().unwrap(), &device_id, 79),
                            generation,
                            "a heartbeat superseded the ACK before its receipt committed"
                        );
                    }
                }
            }
        }));
        queued.send(removal_job(7, "cloud-a")).await.unwrap();
        assert_eq!(next_start(&mut starts).await, (7, "cloud-a".into(), 1));
        queued.send(removal_job(7, "cloud-a")).await.unwrap();
        queued.send(removal_job(7, "cloud-a")).await.unwrap();
        queued.send(removal_job(7, "cloud-b")).await.unwrap();
        assert_eq!(next_start(&mut starts).await, (7, "cloud-b".into(), 1));
        assert_eq!(
            plugin_snapshot_watermark(&document.lock().unwrap(), "cloud-a", 79),
            1,
            "another device started while the first receipt retained its generation"
        );
        receipt.notify_one();
        assert_eq!(next_start(&mut starts).await, (7, "cloud-a".into(), 2));
        queued.send(removal_job(7, "cloud-c")).await.unwrap();
        assert_eq!(next_start(&mut starts).await, (7, "cloud-c".into(), 1));
        assert!(
            starts.try_recv().is_err(),
            "duplicate wakeups ran more than once"
        );
        drop(queued);
        worker.await.unwrap();
    }

    /// A failed task must release its owner/device key and retain a queued
    /// wakeup. Closing the worker must cancel its last receipt rather than
    /// leaving a detached task or a process-global single-flight entry.
    #[tokio::test]
    async fn removal_jobs_isolate_owners_and_release_failed_and_cancelled_tasks() {
        use std::sync::Mutex;
        use tokio::sync::{Notify, oneshot};

        struct Cancelled(Option<oneshot::Sender<()>>);
        impl Drop for Cancelled {
            fn drop(&mut self) {
                if let Some(signal) = self.0.take() {
                    let _ = signal.send(());
                }
            }
        }

        let attempts = Arc::new(Mutex::new(HashMap::<(i64, String), i64>::new()));
        let release = Arc::new(Notify::new());
        let (cancelled, observed_cancellation) = oneshot::channel();
        let cancelled = Arc::new(Mutex::new(Some(cancelled)));
        let (started, mut starts) = mpsc::unbounded_channel();
        let (queued, jobs) = mpsc::channel(16);
        let worker = tokio::spawn(run_job_queue(jobs, Arc::default(), {
            let release = Arc::clone(&release);
            move |job| {
                let release = Arc::clone(&release);
                let attempts = Arc::clone(&attempts);
                let cancelled = Arc::clone(&cancelled);
                let started = started.clone();
                async move {
                    let DeviceJob::PluginRemoval { user_id, device_id } = job else {
                        panic!("the fixture only schedules removal jobs");
                    };
                    let attempt = {
                        let mut attempts = attempts.lock().unwrap();
                        let attempt = attempts.entry((user_id, device_id.clone())).or_default();
                        *attempt += 1;
                        *attempt
                    };
                    let cancellation = if user_id == 7 && attempt == 3 {
                        Some(Cancelled(cancelled.lock().unwrap().take()))
                    } else {
                        None
                    };
                    started.send((user_id, device_id, attempt)).unwrap();
                    if user_id == 7 && attempt == 1 {
                        release.notified().await;
                        panic!("controlled removal task failure");
                    }
                    if cancellation.is_some() {
                        std::future::pending::<()>().await;
                    }
                }
            }
        }));
        queued.send(removal_job(7, "cloud-a")).await.unwrap();
        assert_eq!(next_start(&mut starts).await, (7, "cloud-a".into(), 1));
        queued.send(removal_job(7, "cloud-a")).await.unwrap();
        queued.send(removal_job(8, "cloud-a")).await.unwrap();
        assert_eq!(next_start(&mut starts).await, (8, "cloud-a".into(), 1));
        release.notify_one();
        assert_eq!(next_start(&mut starts).await, (7, "cloud-a".into(), 2));
        queued.send(removal_job(7, "cloud-a")).await.unwrap();
        assert_eq!(next_start(&mut starts).await, (7, "cloud-a".into(), 3));
        drop(queued);
        tokio::time::timeout(Duration::from_secs(2), worker)
            .await
            .expect("the closed worker left an active removal receipt")
            .unwrap();
        observed_cancellation
            .await
            .expect("shutdown did not drop the active receipt");
    }

    fn removal_job(user_id: i64, device_id: &str) -> DeviceJob {
        DeviceJob::PluginRemoval {
            user_id,
            device_id: device_id.to_owned(),
        }
    }

    async fn next_start(
        starts: &mut mpsc::UnboundedReceiver<(i64, String, i64)>,
    ) -> (i64, String, i64) {
        tokio::time::timeout(Duration::from_secs(2), starts.recv())
            .await
            .expect("the expected device follow-up did not start")
            .expect("the worker closed before the expected follow-up")
    }

    #[test]
    fn dispatch_failures_keep_the_source_text() {
        assert_eq!(
            emitter_error_text(&EmitterError::Namespace("/local-executor")),
            "namespace is unavailable"
        );
        assert_eq!(
            emitter_error_text(&EmitterError::InvalidTimeout),
            "invalid timeout"
        );
    }

    /// A socket closed while the capability sync was pending leaves the
    /// recorded `error_message` clean: Source's own text was empty, so the
    /// failed desired-install update must not dirty the column.
    #[test]
    fn a_socket_closed_ack_has_no_error_text() {
        assert_eq!(
            emitter_error_text(&EmitterError::Ack(brz_socket_io::AckError::Socket(
                brz_socket_io::SocketError::Closed
            ))),
            ""
        );
        assert_eq!(
            emitter_error_text(&EmitterError::Ack(brz_socket_io::AckError::Timeout)),
            ""
        );
    }

    /// Only the closed-socket acknowledgement is flattened; the rest of the
    /// acknowledgement class keeps its existing text.
    #[test]
    fn other_ack_errors_keep_their_text() {
        assert_eq!(
            emitter_error_text(&EmitterError::Ack(brz_socket_io::AckError::Socket(
                brz_socket_io::SocketError::InternalChannelFull
            ))),
            "connection closed"
        );
    }

    /// A closed socket and a missing local ACK waiter both keep the source's
    /// callback waiter alive; every other error is classified immediately.
    #[test]
    fn only_closed_and_missing_acks_wait_for_the_deadline() {
        assert!(missing_ack(&EmitterError::Ack(AckError::Timeout)));
        assert!(missing_ack(&EmitterError::Ack(AckError::Socket(
            SocketError::Closed
        ))));
        assert!(!missing_ack(&EmitterError::Ack(AckError::Socket(
            SocketError::InternalChannelFull
        ))));
        assert!(!missing_ack(&EmitterError::Namespace("/local-executor")));
        assert!(!missing_ack(&EmitterError::InvalidTimeout));
    }

    #[tokio::test]
    async fn a_disconnected_socket_waits_out_its_short_deadline() {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(40);
        let start = tokio::time::Instant::now();
        assert_eq!(
            wait_for_deadline(deadline, &ShutdownState::default()).await,
            DeadlineWait::Expired
        );
        assert!(start.elapsed() >= Duration::from_millis(40));
    }

    #[tokio::test]
    async fn an_already_elapsed_deadline_returns_immediately() {
        let start = tokio::time::Instant::now();
        assert_eq!(
            wait_for_deadline(start, &ShutdownState::default()).await,
            DeadlineWait::Expired
        );
        assert!(start.elapsed() < Duration::from_millis(20));
    }

    #[tokio::test]
    async fn shutdown_releases_the_deadline_wait() {
        let shutdown = ShutdownState::default();
        shutdown.initiate();
        let start = tokio::time::Instant::now();
        assert_eq!(
            wait_for_deadline(start + Duration::from_secs(60), &shutdown).await,
            DeadlineWait::Cancelled
        );
        assert!(start.elapsed() < Duration::from_millis(20));
    }
}
