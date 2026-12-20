// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Process-owned workers for enabled DingTalk Messager providers.

use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::Result;
use brz_http::ClientBuilder;
use brz_mysql::MysqlService;
use brz_redis::RedisService;

use futures_util::stream::{self, FuturesUnordered, StreamExt};
use tokio::spawn;

use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::timeout;

use crate::dingtalk_card_inbox::{CardActionInbox, native_delivery_field};
use crate::dingtalk_gateway::{StreamGateway, is_invalid_stream_configuration};
use crate::dingtalk_socket::{CallbackResponse, StreamCallback, StreamEvent, run_stream};
use crate::messager_config::{ConfiguredDingTalkChannel, active_dingtalk_streams};

const MAX_ACTIONS: usize = 16;
const RECOVERY_INTERVAL: Duration = Duration::from_secs(10);
const RECOVERY_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// Outcome of processing the authenticated Stream callback.
pub enum CallbackOutcome {
    Acknowledge(CallbackResponse),
    /// A new card action with this callback's message ID was durably enqueued.
    CardEnqueued(String),
    /// A native delivery was committed and indexed for recovery.
    DeliveryEnqueued {
        id: i64,
        response: CallbackResponse,
    },
}

/// Provide the application's chatbot and card behavior. The owner must
/// authorize card actions before enqueue, and claim records before acting.
pub trait ProviderOwner: Send + Sync + 'static {
    fn handle_callback(
        &self,
        channel_id: i64,
        inbox: &CardActionInbox,
        event: StreamEvent,
    ) -> impl Future<Output = CallbackOutcome> + Send;

    fn run_card_action(
        &self,
        channel_id: i64,
        inbox: &CardActionInbox,
        event_id: &str,
    ) -> impl Future<Output = Result<()>> + Send;
}

/// Own the live Stream and card recovery tasks for this process.
pub struct DingTalkProviders {
    channels: Vec<ChannelWorker>,
}

impl DingTalkProviders {
    /// Discover the active channels and start one provider for each. Pass the
    /// primary database and Redis services so inventory and claims read current data.
    pub async fn start(
        primary_mysql: &MysqlService,
        primary_redis: &RedisService,
        http: ClientBuilder,
        owner: Arc<impl ProviderOwner>,
    ) -> Result<Self> {
        let channels = active_dingtalk_streams(primary_mysql).await?;
        Self::start_configured(channels, primary_redis, http, owner)
    }

    /// Start channels the deployment has assigned to this owner.
    pub fn start_configured(
        channels: Vec<ConfiguredDingTalkChannel>,
        primary_redis: &RedisService,
        http: ClientBuilder,
        owner: Arc<impl ProviderOwner>,
    ) -> Result<Self> {
        if channels.is_empty() {
            return Ok(Self {
                channels: Vec::new(),
            });
        }
        let gateway = Arc::new(StreamGateway::new(http)?);
        Ok(Self::start_on_gateway(
            channels,
            primary_redis,
            gateway,
            owner,
        ))
    }

    /// Use one configured gateway client across all application-owned channels.
    pub fn start_on_gateway(
        channels: Vec<ConfiguredDingTalkChannel>,
        primary_redis: &RedisService,
        gateway: Arc<StreamGateway>,
        owner: Arc<impl ProviderOwner>,
    ) -> Self {
        Self {
            channels: channels
                .into_iter()
                .map(|channel| {
                    ChannelWorker::start(
                        channel,
                        primary_redis.clone(),
                        Arc::clone(&gateway),
                        Arc::clone(&owner),
                    )
                })
                .collect(),
        }
    }

    /// Number of channels whose socket task can currently connect or receive.
    pub fn running_channels(&self) -> usize {
        self.channels
            .iter()
            .filter(|channel| !channel.stream.is_finished())
            .count()
    }

    pub fn connection_status(&self) -> Option<(bool, f64)> {
        let worker = self.channels.iter().find(|c| !c.stream.is_finished())?;
        Some((
            worker.connected.load(Ordering::Relaxed),
            worker.started.elapsed().as_secs_f64(),
        ))
    }

    /// Whether one channel stopped on configuration that reconnecting cannot
    /// repair. The inventory must not restart it until its credentials change
    /// or an explicit restart is requested.
    pub fn permanently_failed(&self, channel_id: i64) -> bool {
        self.channels
            .iter()
            .any(|channel| channel.id == channel_id && channel.permanent.load(Ordering::Relaxed))
    }

    /// Stop receiving callbacks and give claimed actions time to complete.
    pub async fn shutdown(mut self) {
        for channel in &mut self.channels {
            channel.stream.abort();
            if let Some(stop) = channel.stop_recovery.take() {
                let _ = stop.send(());
            }
        }
        for channel in &mut self.channels {
            let _ = (&mut channel.stream).await;
            let _ = (&mut channel.recovery).await;
        }
    }
}

struct ChannelWorker {
    connected: Arc<AtomicBool>,
    started: std::time::Instant,
    id: i64,
    stream: JoinHandle<()>,
    permanent: Arc<AtomicBool>,
    recovery: JoinHandle<()>,
    stop_recovery: Option<oneshot::Sender<()>>,
}

impl ChannelWorker {
    fn start(
        channel: ConfiguredDingTalkChannel,
        redis: RedisService,
        gateway: Arc<StreamGateway>,
        owner: Arc<impl ProviderOwner>,
    ) -> Self {
        let (receipt, queued) = mpsc::channel(MAX_ACTIONS);
        let (stop_recovery, stop) = oneshot::channel();
        let inbox = Arc::new(CardActionInbox::new(redis, channel.id));
        let connected = Arc::new(AtomicBool::new(false));
        let callback = ProviderCallback {
            connected: Arc::clone(&connected),
            channel_id: channel.id,
            inbox: Arc::clone(&inbox),
            receipt,
            owner: Arc::clone(&owner),
        };
        let id = channel.id;
        let permanent = Arc::new(AtomicBool::new(false));
        let stream_permanent = Arc::clone(&permanent);
        Self {
            connected,
            started: std::time::Instant::now(),
            id,
            stream: spawn(async move {
                if let Err(error) = run_stream(id, &gateway, &channel.credentials, &callback).await
                {
                    if is_invalid_stream_configuration(&error) {
                        stream_permanent.store(true, Ordering::Relaxed);
                    }
                    tracing::warn!(channel_id = id, %error, "DingTalk Stream worker exited");
                }
            }),
            permanent,
            recovery: spawn(async move {
                recover(id, &inbox, owner.as_ref(), queued, stop).await;
            }),
            stop_recovery: Some(stop_recovery),
        }
    }
}

impl Drop for ChannelWorker {
    fn drop(&mut self) {
        self.stream.abort();
        self.recovery.abort();
    }
}

struct ProviderCallback<T> {
    connected: Arc<AtomicBool>,
    channel_id: i64,
    inbox: Arc<CardActionInbox>,
    receipt: mpsc::Sender<String>,
    owner: Arc<T>,
}

impl<T: ProviderOwner> StreamCallback for ProviderCallback<T> {
    fn connection_changed(&self, connected: bool) {
        self.connected.store(connected, Ordering::Relaxed);
    }
    async fn handle(&self, event: StreamEvent) -> CallbackResponse {
        match self
            .owner
            .handle_callback(self.channel_id, &self.inbox, event)
            .await
        {
            CallbackOutcome::Acknowledge(response) => response,
            CallbackOutcome::DeliveryEnqueued { id, response } => {
                let _ = self.receipt.try_send(native_delivery_field(id));
                response
            }
            CallbackOutcome::CardEnqueued(event_id) => {
                // A full queue is covered by the channel's durable recovery scan.
                let _ = self.receipt.try_send(event_id);
                CallbackResponse {
                    code: 200,
                    response: "{}".to_owned(),
                }
            }
        }
    }
}

async fn recover(
    channel_id: i64,
    inbox: &CardActionInbox,
    owner: &impl ProviderOwner,
    mut queued: mpsc::Receiver<String>,
    mut stop: oneshot::Receiver<()>,
) {
    let scans = stream::unfold(true, |first| async move {
        if !first {
            tokio::time::sleep(RECOVERY_INTERVAL).await;
        }
        Some((inbox.outstanding().await, false))
    })
    .fuse();
    tokio::pin!(scans);
    let mut actions = FuturesUnordered::new();
    let mut scheduled = HashSet::new();
    let mut pending = VecDeque::new();
    loop {
        while actions.len() < MAX_ACTIONS {
            let Some(event_id) = pending.pop_front() else {
                break;
            };
            actions.push(run_action(channel_id, inbox, owner, event_id));
        }
        tokio::select! {
            biased;
            _ = &mut stop => break,
            Some(event_id) = actions.next(), if !actions.is_empty() => {
                scheduled.remove(&event_id);
            }
            Some(receipts) = scans.next() => match receipts {
                Ok(ids) => {
                    for event_id in ids {
                        if scheduled.insert(event_id.clone()) {
                            pending.push_back(event_id);
                        }
                    }
                }
                Err(_) => tracing::warn!(channel_id, "DingTalk card recovery scan failed"),
            },
            Some(event_id) = queued.recv(), if actions.len() < MAX_ACTIONS => {
                if scheduled.insert(event_id.clone()) {
                    actions.push(run_action(channel_id, inbox, owner, event_id));
                }
            }
        }
    }
    let _ = timeout(RECOVERY_DRAIN_TIMEOUT, async {
        while actions.next().await.is_some() {}
    })
    .await;
}

async fn run_action(
    channel_id: i64,
    inbox: &CardActionInbox,
    owner: &impl ProviderOwner,
    event_id: String,
) -> String {
    if owner
        .run_card_action(channel_id, inbox, &event_id)
        .await
        .is_err()
    {
        tracing::warn!(channel_id, "DingTalk card receipt retained for recovery");
    }
    event_id
}

#[cfg(test)]
mod tests;
