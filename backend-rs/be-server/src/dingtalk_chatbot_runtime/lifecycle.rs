// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! One coordinator owns all starts and stops. Admin writes happen in another
//! process, so successful reads of the primary Messager inventory are authoritative.
use super::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

const REFRESH: Duration = Duration::from_secs(30);

pub(super) struct Inventory<M> {
    pub state: Arc<AppState>,
    pub primary_mysql: MysqlService,
    pub redis_config: RedisConfig,
    pub redis: RedisService,
    pub gateway: Arc<StreamGateway>,
    pub mapper: Arc<M>,
    pub executor_http: brz_http::Client,
    pub executor_url: String,
}

struct Worker {
    fingerprint: [u8; 32],
    provider: DingTalkProviders,
}

type Registry = Arc<Mutex<BTreeMap<i64, Worker>>>;

fn workers(registry: &Registry) -> MutexGuard<'_, BTreeMap<i64, Worker>> {
    registry
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn fingerprint(channel: &ConfiguredDingTalkChannel) -> [u8; 32] {
    let credentials = &channel.credentials;
    Sha256::new()
        .chain_update(credentials.client_id.len().to_be_bytes())
        .chain_update(credentials.client_id.as_bytes())
        .chain_update(credentials.client_secret.as_bytes())
        .finalize()
        .into()
}

struct Restart {
    id: i64,
    reply: oneshot::Sender<Result<bool>>,
}

struct Monitor {
    requests: mpsc::Sender<Restart>,
    task: JoinHandle<()>,
}

/// Non-owning view so notification senders follow restarts and shutdown.
pub(crate) struct ChannelStatus(
    std::sync::Weak<Mutex<BTreeMap<i64, Worker>>>,
    Option<mpsc::WeakSender<Restart>>,
);

impl ChannelStatus {
    pub(crate) fn connection_status(&self, id: i64) -> Option<(bool, f64)> {
        let registry = self.0.upgrade()?;
        workers(&registry).get(&id)?.provider.connection_status()
    }

    pub(crate) async fn restart(&self, channel_id: i64) -> Result<bool> {
        let requests = self
            .1
            .as_ref()
            .and_then(mpsc::WeakSender::upgrade)
            .context("DingTalk inventory stopped")?;
        let (reply, rx) = oneshot::channel();
        requests
            .send(Restart {
                id: channel_id,
                reply,
            })
            .await
            .map_err(|_| anyhow::anyhow!("DingTalk inventory stopped"))?;
        drop(requests);
        rx.await.context("DingTalk restart cancelled")?
    }

    pub(crate) fn is_running(&self, channel_id: i64) -> bool {
        self.0.upgrade().is_some_and(|registry| {
            workers(&registry)
                .get(&channel_id)
                .is_some_and(|worker| worker.provider.running_channels() != 0)
        })
    }
}

pub struct RunningNativeDingTalkChat {
    registry: Registry,
    monitor: Option<Monitor>,
}

impl RunningNativeDingTalkChat {
    pub(super) fn single(id: i64, provider: DingTalkProviders) -> Self {
        let registry = Registry::default();
        workers(&registry).insert(
            id,
            Worker {
                fingerprint: [0; 32],
                provider,
            },
        );
        Self {
            registry,
            monitor: None,
        }
    }

    /// Includes workers in reconnect backoff. This does not imply a live socket.
    pub fn running_channels(&self) -> usize {
        workers(&self.registry)
            .values()
            .map(|w| w.provider.running_channels())
            .sum()
    }

    pub fn is_running(&self, channel_id: i64) -> bool {
        self.status().is_running(channel_id)
    }

    pub(super) fn status(&self) -> ChannelStatus {
        ChannelStatus(
            Arc::downgrade(&self.registry),
            self.monitor.as_ref().map(|m| m.requests.downgrade()),
        )
    }

    /// A disabled, invalid or deleted channel is stopped and returns false.
    pub async fn restart(&self, channel_id: i64) -> Result<bool> {
        self.status().restart(channel_id).await
    }

    pub async fn shutdown(self) {
        if let Some(Monitor { requests, task }) = self.monitor {
            drop(requests);
            if let Err(error) = task.await {
                tracing::warn!(%error,"DingTalk inventory stopped unexpectedly");
            }
        }
        stop_all(&self.registry).await;
    }
}

async fn stop_all(registry: &Registry) {
    let mut stopping = tokio::task::JoinSet::new();
    let remaining = std::mem::take(&mut *workers(registry));
    for worker in remaining.into_values() {
        stopping.spawn(worker.provider.shutdown());
    }
    while let Some(result) = stopping.join_next().await {
        if let Err(error) = result {
            tracing::warn!(%error,"DingTalk channel shutdown failed");
        }
    }
}

impl<M: ChatbotUserMapper + CardStaffMapper + Send + 'static> Inventory<M> {
    pub(super) async fn start(self) -> Result<RunningNativeDingTalkChat> {
        let registry = Registry::default();
        // An unavailable inventory must not keep the HTTP gateway from
        // serving; the monitor retries on its next tick. A per-channel start
        // failure is likewise isolated so other channels still run.
        let channels = match active_dingtalk_streams(&self.primary_mysql).await {
            Ok(channels) => channels,
            Err(error) => {
                tracing::warn!(%error, "DingTalk Stream inventory unavailable; gateway continues");
                Vec::new()
            }
        };
        if let Err(error) = self.apply(&registry, channels, None).await {
            tracing::warn!(%error, "DingTalk Stream channels could not all start; gateway continues");
        }
        let (requests, queue) = mpsc::channel(16);
        let task = tokio::spawn(self.watch(Arc::clone(&registry), queue));
        Ok(RunningNativeDingTalkChat {
            registry,
            monitor: Some(Monitor { requests, task }),
        })
    }

    async fn watch(self, registry: Registry, mut queue: mpsc::Receiver<Restart>) {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + REFRESH, REFRESH);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let request = tokio::select! {
                biased;
                next = queue.recv() => match next {
                    Some(request) => Some(request),
                    None => break,
                },
                _ = tick.tick() => None,
            };
            // Do not treat a failed database read as a request to remove all channels.
            let current = active_dingtalk_streams(&self.primary_mysql).await;
            if queue.is_closed() {
                break;
            }
            let result = match current {
                Ok(channels) => {
                    self.apply(&registry, channels, request.as_ref().map(|r| r.id))
                        .await
                }
                Err(error) => Err(error),
            };
            if let Some(request) = request {
                let running = workers(&registry)
                    .get(&request.id)
                    .is_some_and(|w| w.provider.running_channels() != 0);
                let _ = request.reply.send(result.map(|_| running));
            } else if let Err(error) = result {
                tracing::warn!(%error,"DingTalk channel refresh failed");
            }
        }
        stop_all(&registry).await;
    }

    async fn apply(
        &self,
        registry: &Registry,
        channels: Vec<ConfiguredDingTalkChannel>,
        restart: Option<i64>,
    ) -> Result<()> {
        let mut desired: BTreeMap<_, _> = channels.into_iter().map(|c| (c.id, c)).collect();
        let stop = {
            let active = workers(registry);
            active
                .iter()
                .filter_map(|(&id, worker)| {
                    if keep(
                        id,
                        worker.fingerprint,
                        worker.provider.running_channels() > 0,
                        worker.provider.permanently_failed(id),
                        desired.get(&id),
                        restart,
                    ) {
                        desired.remove(&id);
                        None
                    } else {
                        Some(id)
                    }
                })
                .collect::<Vec<_>>()
        };
        // Drain each old receiver before reusing its channel ID or credentials.
        for id in stop {
            let old = workers(registry).remove(&id);
            if let Some(worker) = old {
                worker.provider.shutdown().await;
            }
        }
        let mut failure = None;
        for (id, channel) in desired {
            // Preserve the independent inbox connections used by the startup path.
            let inbox = match crate::startup::redis::shared(&self.redis_config).await {
                Ok(inbox) => inbox,
                Err(error) => {
                    tracing::warn!(channel_id=id,%error,"Failed to configure DingTalk inbox Redis");
                    if restart.is_none_or(|requested| requested == id) {
                        failure = Some(anyhow::Error::from(error));
                    }
                    continue;
                }
            };
            let runtime = Arc::new(NativeDingTalkChat {
                channel_id: id,
                state: Arc::clone(&self.state),
                primary_mysql: self.primary_mysql.clone(),
                redis: self.redis.clone(),
                mapper: Arc::clone(&self.mapper),
                executor_http: self.executor_http.clone(),
                executor_url: self.executor_url.clone(),
            });
            let fingerprint = fingerprint(&channel);
            let provider = runtime.start_configured(channel, &inbox, Arc::clone(&self.gateway));
            workers(registry).insert(
                id,
                Worker {
                    fingerprint,
                    provider,
                },
            );
        }
        failure.map_or(Ok(()), Err)
    }
}

fn keep(
    id: i64,
    old: [u8; 32],
    running: bool,
    permanent: bool,
    desired: Option<&ConfiguredDingTalkChannel>,
    restart: Option<i64>,
) -> bool {
    // A permanent configuration failure is kept stopped: retrying it every
    // refresh tick would reconnect forever. Rotated credentials change the
    // fingerprint, and an explicit restart also reconnects.
    restart != Some(id)
        && desired.is_some_and(|next| fingerprint(next) == old)
        && (running || permanent)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn restart_reports_the_requested_worker_and_shutdown_waits_for_the_monitor() {
        let (requests, mut queue) = mpsc::channel::<Restart>(1);
        let (done, mut stopped) = oneshot::channel();
        let task = tokio::spawn(async move {
            while let Some(request) = queue.recv().await {
                let _ = request.reply.send(Ok(request.id == 7));
            }
            let _ = done.send(());
        });
        let running = RunningNativeDingTalkChat {
            registry: Registry::default(),
            monitor: Some(Monitor { requests, task }),
        };
        let status = running.status();
        assert!(status.0.upgrade().is_some());
        assert!(!running.is_running(8));
        assert_eq!(running.running_channels(), 0);
        assert!(running.restart(7).await.unwrap());
        assert!(status.restart(7).await.unwrap());
        assert!(!running.restart(8).await.unwrap());
        running.shutdown().await;
        assert!(status.0.upgrade().is_none());
        assert!(status.restart(7).await.is_err());
        assert!(!status.is_running(7));
        assert_eq!(stopped.try_recv(), Ok(()));
    }

    #[test]
    fn refresh_keeps_healthy_unchanged_streams_only() {
        let mut channel = ConfiguredDingTalkChannel {
            id: 7,
            credentials: CardCredentials {
                client_id: "first".into(),
                client_secret: "example".into(),
            },
        };
        let old = fingerprint(&channel);
        assert!(keep(7, old, true, false, Some(&channel), None));
        assert!(keep(7, old, true, false, Some(&channel), Some(8)));
        assert!(!keep(7, old, true, false, Some(&channel), Some(7)));
        assert!(!keep(7, old, false, false, Some(&channel), None));
        // A permanent configuration failure stays stopped until a restart.
        assert!(keep(7, old, false, true, Some(&channel), None));
        assert!(!keep(7, old, false, true, Some(&channel), Some(7)));
        assert!(!keep(7, old, false, false, None, None));
        assert!(!keep(7, old, true, false, None, None));
        channel.credentials.client_secret = "rotated".into();
        assert!(!keep(7, old, true, false, Some(&channel), None));
        assert!(!keep(7, old, false, true, Some(&channel), None));
        channel.credentials.client_secret = "example".into();
        channel.credentials.client_id = "second".into();
        assert!(!keep(7, old, true, false, Some(&channel), None));
        assert!(!keep(7, old, false, true, Some(&channel), None));
    }
}
