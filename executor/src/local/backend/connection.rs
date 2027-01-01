// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use futures_util::{
    future::{Fuse, FusedFuture},
    FutureExt,
};

use super::{
    client::{reconcile_device_plugins, PluginReconcileTrigger},
    *,
};

pub(super) mod retry;
use super::reconcile_diagnostics::{Admission, Schedule, Worker};
use retry::{RetryBackoff, AUTHENTICATION_RETRY_PREFIX};

/// Low-frequency plugin drift fallback. Registration sync and change
/// notifications carry the common paths; this only covers missed signals.
const PLUGIN_RECONCILE_INTERVAL: Duration = Duration::from_secs(600);
/// Extra per-runtime spread so fleets do not reconcile in lockstep.
const PLUGIN_RECONCILE_JITTER_SECS: u64 = 120;

/// Stable per-runtime offset for the plugin reconcile fallback.
fn plugin_reconcile_delay(runtime_instance_id: &str) -> Duration {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in runtime_instance_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let interval = config::duration_from_env(
        "LOCAL_PLUGIN_RECONCILE_INTERVAL",
        PLUGIN_RECONCILE_INTERVAL.as_secs(),
    );
    let jitter = config::duration_from_env(
        "LOCAL_PLUGIN_RECONCILE_JITTER",
        PLUGIN_RECONCILE_JITTER_SECS,
    );
    interval + Duration::from_secs(hash % jitter.as_secs())
}

impl<T, R> LocalBackendRunner<T, R>
where
    T: LocalBackendTransport,
    R: TaskRunner,
{
    pub async fn run_forever(mut self) -> Result<(), String> {
        self.connection_status.store(false, Ordering::Release);
        let auth_home = crate::config::paths::executor_home();
        let _auth_broker = if self.external_plugin_auth_broker {
            None
        } else {
            let config = Arc::clone(&self.client.config);
            let verified_scope = Arc::clone(&self.verified_capability_scope);
            let connection_epoch = Arc::clone(&self.connection_epoch);
            let scope = move || -> Pin<Box<dyn Future<Output = Option<Value>> + Send>> {
                let config = Arc::clone(&config);
                let verified_scope = Arc::clone(&verified_scope);
                let connection_epoch = Arc::clone(&connection_epoch);
                Box::pin(async move {
                    let epoch = *connection_epoch.lock().ok()?;
                    let account = capability::verified_capability_scope(&verified_scope, &config)
                        .await
                        .ok()?;
                    let current_epoch = *connection_epoch.lock().ok()?;
                    (current_epoch == epoch).then(|| json!(account))
                })
            };
            Some(
                crate::plugin_account_auth::broker::start_with_scope(
                    self.client.transport.clone(),
                    auth_home,
                    self.connection_status.clone(),
                    matches!(self.client.config.device_type.as_str(), "cloud" | "remote"),
                    scope,
                )
                .await
                .map_err(|error| error.to_string())?,
            )
        };
        let _connector_sync = connector_sync::start_cloud_connector_sync(
            self.external_plugin_auth_broker,
            Arc::clone(&self.client.config),
            self.runtime_work_handler.clone(),
            Arc::clone(&self.connection_status),
            Arc::clone(&self.connector_sync_trigger),
        );
        if let Some(event_hub) = self.runtime_event_hub.clone() {
            self.start_runtime_event_forwarder(event_hub);
        }
        self.register_handlers();
        let session_gateway = if self.start_session_gateway {
            match &self.session_handler {
                Some(handler) => start_session_gateway(Arc::clone(handler)).await?,
                None => None,
            }
        } else {
            None
        };
        self.client.set_runtime_transfer_port(
            session_gateway
                .as_ref()
                .map(|gateway| gateway.local_addr.port()),
        );
        let _session_gateway = session_gateway;
        let mut retry = RetryBackoff::new(
            self.client.config.reconnect_delay,
            self.client.config.reconnect_delay_max,
        );
        write_executor_log_line(&local_backend_starting_log_line(
            &self.client.config.backend_url,
            &self.client.config.device_id,
        ));

        loop {
            match self.connect_and_register().await {
                Ok(()) => {
                    write_executor_log_line(&local_backend_registered_log_line(
                        &self.client.config.backend_url,
                        &self.client.config.device_id,
                    ));
                    let stable_connection = self.heartbeat_until_reconnect().await;
                    if stable_connection {
                        retry.reset();
                    } else {
                        sleep(retry.after_failure(false)).await;
                    }
                }
                Err(error) => {
                    self.connection_status.store(false, Ordering::Release);
                    let _ = self.client.transport.disconnect().await;
                    write_executor_error_line(&local_backend_connection_failure_log_line(
                        &self.client.config.backend_url,
                        &error,
                    ));
                    let authentication = error.starts_with(AUTHENTICATION_RETRY_PREFIX);
                    let delay = retry.after_failure(authentication);
                    write_executor_log_line(&format_executor_log(
                        "local backend reconnect scheduled",
                        &[
                            ("retry_delay_seconds", delay.as_secs().to_string()),
                            (
                                "reason",
                                if authentication {
                                    "authentication"
                                } else {
                                    "connection"
                                }
                                .to_owned(),
                            ),
                        ],
                    ));
                    if authentication {
                        crate::plugin_account_auth::broker::runtime::authentication_cooldown(delay)
                            .await;
                    } else {
                        sleep(delay).await;
                    }
                }
            }
        }
    }

    pub async fn connect_and_register(&self) -> Result<(), String> {
        let previous_reconcile = {
            let _epoch = self.connection_epoch.lock().expect("connection epoch lock");
            self.connection_status.store(false, Ordering::Release);
            if let Ok(mut route_id) = self.device_route_id.lock() {
                *route_id = None;
            }
            if let Ok(mut registration) = self.registered_device.lock() {
                *registration = None;
            }
            self.plugin_reconcile_pending_registration
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            self.plugin_reconcile_task
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take()
        };
        if let Some(task) = previous_reconcile {
            task.abort();
            // Cancellation must drop the old admission guard before a new
            // registration can enqueue or start its own reconciliation.
            let _ = task.await;
        }
        let epoch = *self.connection_epoch.lock().expect("connection epoch lock");
        self.client.connect().await?;
        match self
            .client
            .register_device(self.client.config.registration_timeout)
            .await
        {
            Ok(Some(registration)) => {
                let cloud_target = matches!(registration.device_type.as_str(), "cloud" | "remote");
                if let Some(handler) = &self.session_handler {
                    handler
                        .lock()
                        .expect("session handler lock")
                        .prepare_terminal_reconnect();
                }
                if let Err(error) = self.publish_registered_connection(epoch, registration) {
                    let _ = self.client.disconnect().await;
                    return Err(error);
                }
                if let Some(handler) = &self.runtime_work_handler {
                    handler.backend_device_registered();
                }
                self.trigger_runtime_work_poll();
                if cloud_target {
                    self.trigger_plugin_reconcile(PluginReconcileTrigger::Registration);
                }
                Ok(())
            }
            Ok(None) => {
                let _ = self.client.disconnect().await;
                Err("device registration was rejected by backend".to_owned())
            }
            Err(error) => {
                let _ = self.client.disconnect().await;
                Err(error)
            }
        }
    }

    pub(super) fn trigger_plugin_reconcile(&self, trigger: PluginReconcileTrigger) -> Admission {
        // Close notifications must either retire the installed worker or make
        // this trigger ineligible before it can publish another worker.
        let _epoch = self.connection_epoch.lock().expect("connection epoch lock");
        if !self.connection_status.load(Ordering::Acquire) {
            return Admission::Unavailable(self.plugin_reconcile_clock.now());
        }
        let Some(mut registration) = self
            .registered_device
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
        else {
            return Admission::Unavailable(self.plugin_reconcile_clock.now());
        };
        let config = Arc::clone(&self.client.config);
        if registration.route_id.trim().is_empty() {
            registration.route_id = config.device_id.clone();
        }
        // Retain only the newest registration while sharing one request sequence.
        let mut pending = self
            .plugin_reconcile_pending_registration
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if trigger == PluginReconcileTrigger::Registration {
            *pending = Some(registration.clone());
        }
        let Ok(guard) = Arc::clone(&self.plugin_reconcile_lock).try_lock_owned() else {
            return Admission::Busy(self.plugin_reconcile_clock.now());
        };
        let request = pending
            .take()
            .map(|registration| (registration, PluginReconcileTrigger::Registration))
            .unwrap_or((registration, trigger));
        drop(pending);
        // The backend may answer over this same socket while reconciling.
        // Keep registration, heartbeats and task admission independent of it.
        let mut task = self
            .plugin_reconcile_task
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let worker = Worker::new(
            &config,
            *_epoch,
            guard,
            Arc::clone(&self.plugin_reconcile_clock),
        );
        let worker_id = worker.id();
        let admitted = worker.admitted_clock();
        *task = Some(tokio::spawn(reconcile_registered_plugins(
            config,
            self.capability_sync_handler.clone(),
            request,
            worker,
            Arc::clone(&self.plugin_reconcile_pending_registration),
        )));
        Admission::Started(worker_id, admitted)
    }

    /// Publish readiness atomically with respect to connection-close notifications.
    pub(super) fn publish_registered_connection(
        &self,
        registered_epoch: u64,
        registration: RegisteredDevice,
    ) -> Result<(), String> {
        let epoch = self.connection_epoch.lock().expect("connection epoch lock");
        if *epoch != registered_epoch {
            return Err("local backend connection closed during registration".to_owned());
        }
        if let Ok(mut slot) = self.device_route_id.lock() {
            *slot = (!registration.route_id.is_empty()).then(|| registration.route_id.clone());
        }
        log_executor_event(
            "local backend device record registered",
            &[(
                "device_record_id",
                registration
                    .record_id
                    .map(|id| id.to_string())
                    .unwrap_or_default(),
            )],
        );
        if let Ok(mut slot) = self.registered_device.lock() {
            *slot = Some(registration);
        }
        self.connection_status.store(true, Ordering::Release);
        crate::plugin_account_auth::broker::runtime::reconnected();
        self.notify_backend_status_changed();
        crate::plugin_account_auth::broker::request_reconcile(None);
        self.connector_sync_trigger.notify_one();
        Ok(())
    }

    pub(super) async fn heartbeat_until_reconnect(&self) -> bool {
        enum RunnerTick {
            ConnectionStatus,
            Heartbeat,
            HeartbeatResult(Result<bool, String>),
            RuntimeWork,
            PluginReconcile,
        }

        let mut consecutive_failures = 0_u32;
        let mut observed_successful_heartbeat = false;
        let mut next_connection_status_poll_at =
            Instant::now() + RUNTIME_EVENT_CONNECTION_POLL_INTERVAL;
        let mut next_heartbeat_at = Instant::now();
        let heartbeat = Fuse::terminated();
        tokio::pin!(heartbeat);
        let mut next_runtime_work_poll_at =
            Instant::now() + self.client.config.runtime_work_poll_interval;
        let reconcile_period = plugin_reconcile_delay(&self.client.config.runtime_instance_id);
        let reconcile_epoch = *self.connection_epoch.lock().expect("connection epoch lock");
        let (mut reconcile_schedule, mut next_plugin_reconcile_at) = Schedule::new(
            &self.client.config,
            reconcile_epoch,
            reconcile_period,
            Arc::clone(&self.plugin_reconcile_clock),
        );
        let terminal_event_notifier = self.session_handler.as_ref().map(|handler| {
            handler
                .lock()
                .expect("session handler lock")
                .terminal_event_notifier()
        });
        let terminal_relay = self.relay_terminal_events_until_error(terminal_event_notifier);
        tokio::pin!(terminal_relay);
        loop {
            let tick = tokio::select! {
                _ = sleep_until(next_connection_status_poll_at) => RunnerTick::ConnectionStatus,
                result = &mut heartbeat => RunnerTick::HeartbeatResult(result),
                _ = sleep_until(next_heartbeat_at), if heartbeat.is_terminated() => RunnerTick::Heartbeat,
                _ = self.client.remote_task_access.changed(),
                    if self.client.config.device_type == "app" => RunnerTick::Heartbeat,
                _ = sleep_until(next_runtime_work_poll_at) => RunnerTick::RuntimeWork,
                _ = sleep_until(next_plugin_reconcile_at.instant) => RunnerTick::PluginReconcile,
                result = &mut terminal_relay => {
                    let error = result.expect_err("terminal relay only stops on error");
                    write_executor_error_line(&format_executor_log(
                        "terminal event relay paused until reconnect",
                        &[("error", error)],
                    ));
                    break;
                }
            };
            if matches!(tick, RunnerTick::ConnectionStatus) {
                if !self.connection_status.load(Ordering::Acquire) {
                    break;
                }
                next_connection_status_poll_at =
                    Instant::now() + RUNTIME_EVENT_CONNECTION_POLL_INTERVAL;
                continue;
            }
            if matches!(tick, RunnerTick::RuntimeWork) {
                self.trigger_runtime_work_poll();
                next_runtime_work_poll_at =
                    Instant::now() + self.client.config.runtime_work_poll_interval;
                continue;
            }
            if matches!(tick, RunnerTick::PluginReconcile) {
                let observed = self.plugin_reconcile_clock.now();
                let admission = self.trigger_plugin_reconcile(PluginReconcileTrigger::Periodic);
                let next_period = plugin_reconcile_delay(&self.client.config.runtime_instance_id);
                next_plugin_reconcile_at =
                    reconcile_schedule.tick(observed, admission, next_period);
                continue;
            }
            let RunnerTick::HeartbeatResult(result) = tick else {
                if let Some(handler) = &self.session_handler {
                    handler
                        .lock()
                        .expect("session handler lock")
                        .reap_expired_sessions();
                }
                let now = Instant::now();
                if heartbeat.is_terminated() {
                    next_heartbeat_at = now + self.client.config.heartbeat_timeout;
                }
                // A consent change supersedes the payload without extending the
                // in-flight acknowledgement deadline.
                let deadline = next_heartbeat_at;
                heartbeat.set(
                    async move {
                        self.client
                            .send_heartbeat(deadline.saturating_duration_since(Instant::now()))
                            .await
                    }
                    .fuse(),
                );
                continue;
            };
            let failure = match result {
                Ok(true) => {
                    consecutive_failures = 0;
                    observed_successful_heartbeat = true;
                    next_heartbeat_at = Instant::now() + self.client.config.heartbeat_interval;
                    continue;
                }
                Ok(false) => "device heartbeat was rejected by backend".to_owned(),
                Err(error) => error,
            };

            consecutive_failures += 1;
            write_executor_error_line(&local_backend_heartbeat_failure_log_line(
                &self.client.config.backend_url,
                &failure,
            ));
            if consecutive_failures >= MAX_CONSECUTIVE_HEARTBEAT_FAILURES {
                break;
            }
        }

        self.connection_status.store(false, Ordering::Release);
        self.notify_backend_status_changed();
        if let Err(error) = self.client.disconnect().await {
            write_executor_error_line(&format_executor_log(
                "local backend stale connection cleanup failed",
                &[("error", error)],
            ));
        }
        observed_successful_heartbeat
    }
}

async fn reconcile_registered_plugins(
    config: Arc<LocalBackendConfig>,
    handler: Option<Arc<dyn CapabilitySyncRpcHandler>>,
    mut request: (RegisteredDevice, PluginReconcileTrigger),
    mut worker: Worker,
    pending_registration: Arc<Mutex<Option<RegisteredDevice>>>,
) {
    worker.start();
    loop {
        let sequence = worker.sequence(request.1);
        let applied = match (request.1, handler.clone()) {
            (PluginReconcileTrigger::Periodic, Some(handler)) => {
                let device_id = request.0.route_id.clone();
                tokio::task::spawn_blocking(move || handler.healthy_plugin_revision(&device_id))
                    .await
                    .ok()
                    .flatten()
            }
            _ => None,
        };
        if let Err(error) =
            reconcile_device_plugins(&config, &request.0, request.1, &sequence, applied).await
        {
            write_executor_error_line(&format_executor_log(
                "plugin reconcile fallback failed",
                &[("error", error)],
            ));
        }
        let next = {
            let mut pending = pending_registration
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let next = pending.take();
            if next.is_none() {
                // Release admission under the same lock used to queue registrations.
                // A new registration must either wake this sequence or start its own.
                worker.release();
            }
            next
        };
        let Some(registration) = next else {
            return;
        };
        request = (registration, PluginReconcileTrigger::Registration);
    }
}
