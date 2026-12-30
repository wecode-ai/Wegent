//! Account-coalesced history maintenance owned by the Socket.IO lifecycle.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Duration;

use brz_mysql::MysqlResult;
use tokio::sync::mpsc;
use tokio::time::Instant;
use wegent_plugin_runtime::BuiltinHistoryQueue;

use crate::shutdown_state::ShutdownState;
use wegent_plugin_runtime::PluginState;

use super::runtime::DeviceJob;

const MAX_IN_FLIGHT: usize = 4;
const RETRY_AFTER: Duration = Duration::from_secs(1);

pub(super) async fn run_worker(
    accounts: mpsc::Receiver<i64>,
    plugins: Arc<PluginState>,
    shutdown: Arc<ShutdownState>,
    registration: mpsc::Sender<DeviceJob>,
) {
    let queue = plugins.builtin_history.clone();
    run_accounts(accounts, queue, shutdown, move |user_id| {
        let plugins = Arc::clone(&plugins);
        let registration = registration.clone();
        async move { process_account(&plugins, &registration, user_id).await }
    })
    .await;
}

async fn process_account(
    plugins: &PluginState,
    registration: &mpsc::Sender<DeviceJob>,
    user_id: i64,
) -> MysqlResult<bool> {
    if !wegent_plugin_runtime::refresh_builtin_history(plugins, user_id).await? {
        return Ok(false);
    }
    dispatch_devices(
        &plugins.builtin_history,
        registration,
        user_id,
        |record_id, device_id| async move {
            wegent_plugin_runtime::reconcile_builtin_for_device(
                plugins, user_id, record_id, &device_id,
            )
            .await
        },
    )
    .await
}

async fn dispatch_devices<F, J>(
    queue: &BuiltinHistoryQueue,
    registration: &mpsc::Sender<DeviceJob>,
    user_id: i64,
    reconcile: F,
) -> MysqlResult<bool>
where
    F: Fn(i64, String) -> J,
    J: Future<Output = MysqlResult<()>>,
{
    for device in queue.devices(user_id)? {
        let Ok(dispatch) = registration.try_reserve() else {
            // Keep remaining devices admitted without repeating writes behind a full queue.
            return Ok(false);
        };
        let reconciled = reconcile(device.record_id, device.device_id.clone()).await;
        if matches!(&reconciled, Err(brz_mysql::MysqlError::InvalidQuery { reason })
            if matches!(reason.as_str(), "device_binding_changed" | "BUILTIN_CLOUD_DEVICE_REQUIRED"))
        {
            // A deleted or rebound record must not hold the account's remaining devices.
            queue.complete_device(user_id, &device)?;
            continue;
        }
        reconciled?;
        dispatch.send(DeviceJob::BuiltinHistoryReady {
            user_id,
            record_id: device.record_id,
            device_id: device.device_id.clone(),
        });
        queue.complete_device(user_id, &device)?;
    }
    queue.finish_account(user_id)
}

/// A retry occupies one bounded queue entry, never a worker waiting on an account lock.
async fn run_accounts<F, J>(
    mut accounts: mpsc::Receiver<i64>,
    queue: BuiltinHistoryQueue,
    shutdown: Arc<ShutdownState>,
    process: F,
) where
    F: Fn(i64) -> J,
    J: Future<Output = MysqlResult<bool>> + Send + 'static,
{
    let mut waiting = BTreeSet::<(Instant, i64)>::new();
    let mut in_flight = tokio::task::JoinSet::new();
    let mut owners = HashMap::new();
    let stopping = shutdown.wait();
    tokio::pin!(stopping);
    loop {
        if shutdown.is_terminating() {
            break;
        }
        while in_flight.len() < MAX_IN_FLIGHT {
            let Some((at, user_id)) = waiting.first().copied() else {
                break;
            };
            if at > Instant::now() {
                break;
            }
            waiting.pop_first();
            let task = in_flight.spawn(process(user_id));
            owners.insert(task.id(), user_id);
        }
        let wake_at = waiting
            .first()
            .filter(|_| in_flight.len() < MAX_IN_FLIGHT)
            .map(|(at, _)| *at);
        tokio::select! {
            () = &mut stopping => break,
            account = accounts.recv() => {
                let Some(user_id) = account else { break; };
                waiting.insert((Instant::now(), user_id));
            }
            finished = in_flight.join_next_with_id(), if !in_flight.is_empty() => {
                let (id, result) = match finished {
                    Some(Ok((id, result))) => (id, Some(result)),
                    Some(Err(error)) => (error.id(), None),
                    None => continue,
                };
                let Some(user_id) = owners.remove(&id) else { continue; };
                if !matches!(result, Some(Ok(true))) {
                    if matches!(result, Some(Err(_)) | None) {
                        tracing::warn!(user_id, "builtin history follow-up failed; retaining pending devices");
                    }
                    waiting.insert((Instant::now() + RETRY_AFTER, user_id));
                }
            }
            () = async {
                if let Some(at) = wake_at {
                    tokio::time::sleep_until(at).await;
                }
            }, if wake_at.is_some() => {}
        }
    }
    queue.close();
    in_flight.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    #[tokio::test]
    async fn full_registration_queue_retains_undispatched_devices() {
        let queue = BuiltinHistoryQueue::default();
        let (sender, _accounts) = mpsc::channel(4);
        queue.install(sender).unwrap();
        queue.request(7, 71, "cloud-a").unwrap();
        queue.request(7, 72, "cloud-b").unwrap();
        let (registration, mut delivered) = mpsc::channel(1);
        registration
            .try_send(DeviceJob::RegisterSync {
                user_id: 9,
                device_id: "occupied".into(),
            })
            .unwrap();
        assert!(
            !dispatch_devices(&queue, &registration, 7, |_, _| async {
                panic!("a full dispatch queue must not start another installation write");
            })
            .await
            .unwrap()
        );
        assert_eq!(queue.devices(7).unwrap().len(), 2);
        delivered.try_recv().unwrap();
        assert!(
            !dispatch_devices(&queue, &registration, 7, |_, _| async { Ok(()) })
                .await
                .unwrap()
        );
        let remaining = queue.devices(7).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].record_id, 72);
        assert!(
            matches!(delivered.try_recv().unwrap(), DeviceJob::BuiltinHistoryReady { record_id: 71, device_id, .. } if device_id == "cloud-a")
        );
        assert!(
            dispatch_devices(&queue, &registration, 7, |_, _| async { Ok(()) })
                .await
                .unwrap()
        );
        assert!(queue.devices(7).unwrap().is_empty());
        assert!(
            matches!(delivered.try_recv().unwrap(), DeviceJob::BuiltinHistoryReady { record_id: 72, device_id, .. } if device_id == "cloud-b")
        );
    }

    #[tokio::test]
    async fn stale_owned_record_does_not_block_other_devices_or_dispatch_its_alias() {
        let queue = BuiltinHistoryQueue::default();
        let (sender, _accounts) = mpsc::channel(4);
        queue.install(sender).unwrap();
        queue.request(7, 71, "stale-alias").unwrap();
        queue.request(7, 72, "cloud-b").unwrap();
        let (registration, mut delivered) = mpsc::channel(1);
        assert!(
            dispatch_devices(&queue, &registration, 7, |record_id, _| async move {
                if record_id == 71 {
                    return Err(brz_mysql::MysqlError::InvalidQuery {
                        reason: "device_binding_changed".into(),
                    });
                }
                Ok(())
            })
            .await
            .unwrap()
        );
        assert!(queue.devices(7).unwrap().is_empty());
        assert!(
            matches!(delivered.try_recv().unwrap(), DeviceJob::BuiltinHistoryReady { record_id: 72, device_id, .. } if device_id == "cloud-b")
        );
        assert!(delivered.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn busy_account_releases_a_worker_and_retains_its_devices_for_retry() {
        let queue = BuiltinHistoryQueue::default();
        let (sender, accounts) = mpsc::channel(8);
        queue.install(sender).unwrap();
        let shutdown = Arc::new(ShutdownState::default());
        let attempts = Arc::new(Mutex::new(HashMap::new()));
        let (started, mut starts) = mpsc::unbounded_channel();
        let worker = tokio::spawn(run_accounts(
            accounts,
            queue.clone(),
            Arc::clone(&shutdown),
            {
                let queue = queue.clone();
                move |user_id| {
                    let queue = queue.clone();
                    let attempts = Arc::clone(&attempts);
                    let started = started.clone();
                    async move {
                        let attempt = {
                            let mut attempts = attempts.lock().unwrap();
                            let attempt = attempts.entry(user_id).or_insert(0);
                            *attempt += 1;
                            *attempt
                        };
                        started.send((user_id, attempt)).unwrap();
                        if user_id == 7 && attempt == 1 {
                            return Ok(false);
                        }
                        for device in queue.devices(user_id)? {
                            queue.complete_device(user_id, &device)?;
                        }
                        queue.finish_account(user_id)
                    }
                }
            },
        ));
        queue.request(7, 71, "cloud-a").unwrap();
        queue.request(7, 72, "cloud-b").unwrap();
        queue.request(8, 81, "cloud-c").unwrap();
        let initial = BTreeSet::from([starts.recv().await.unwrap(), starts.recv().await.unwrap()]);
        assert_eq!(initial, BTreeSet::from([(7, 1), (8, 1)]));
        assert!(starts.try_recv().is_err());
        tokio::time::advance(RETRY_AFTER).await;
        assert_eq!(starts.recv().await, Some((7, 2)));
        assert!(queue.devices(7).unwrap().is_empty());
        shutdown.initiate();
        tokio::time::advance(RETRY_AFTER).await;
        worker.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_cancels_the_bounded_inflight_set_and_closes_admission() {
        struct Inflight(Arc<AtomicUsize>);
        impl Drop for Inflight {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let queue = BuiltinHistoryQueue::default();
        let (sender, accounts) = mpsc::channel(8);
        queue.install(sender).unwrap();
        let shutdown = Arc::new(ShutdownState::default());
        let gateway = shutdown.gateway_workers();
        let active = Arc::new(AtomicUsize::new(0));
        let (started, mut starts) = mpsc::unbounded_channel();
        let worker = tokio::spawn(run_accounts(
            accounts,
            queue.clone(),
            Arc::clone(&shutdown),
            {
                let active = Arc::clone(&active);
                move |user_id| {
                    let active = Arc::clone(&active);
                    let started = started.clone();
                    async move {
                        let _guard = Inflight(Arc::clone(&active));
                        active.fetch_add(1, Ordering::SeqCst);
                        started.send(user_id).unwrap();
                        std::future::pending::<MysqlResult<bool>>().await
                    }
                }
            },
        ));
        for user_id in 1..=5 {
            queue.request(user_id, user_id * 10, "cloud").unwrap();
        }
        for _ in 0..MAX_IN_FLIGHT {
            starts.recv().await.unwrap();
        }
        assert_eq!(active.load(Ordering::SeqCst), MAX_IN_FLIGHT);
        assert!(starts.try_recv().is_err());
        drop(gateway);
        tokio::time::timeout(RETRY_AFTER / 2, worker)
            .await
            .expect("gateway exit must wake the worker before its next retry")
            .unwrap();
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert!(queue.request(9, 91, "closed").is_err());
    }
}
