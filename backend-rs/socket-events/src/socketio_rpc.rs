// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Process-owned Socket.IO Redis-adapter RPC client.
//!
//! The source backend runs a `socketio.AsyncServer` whose `AsyncRedisManager`
//! keeps one long-lived Redis subscription on the `socketio` channel. A
//! `sio.call(event, data, to=sid, namespace=namespace)` publish carries a
//! `callback` identity (`[sid, namespace, id]`) and the adapter delivers the
//! peer's acknowledgement as a `callback` message on that subscription.
//!
//! The migrated handlers that perform such a call run without a Python
//! Socket.IO server, so this module owns the equivalent subscription for the
//! Rust process: one startup-owned reader task subscribes to `socketio`,
//! routes `callback` messages to in-flight calls, and reconnects with a
//! bounded budget.
//!
//! The subscription uses a dedicated Tokio TCP connection with the shared
//! Breeze RESP codec. It never shares a pooled
//! request/response session: unsolicited push frames must not be mistaken for
//! command replies.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use brz_redis::RedisService;
use brz_redis::resp::encoder::encode_command_slices;
use brz_redis::resp::{ParseResult, parse_reply};

use bytes::{Bytes, BytesMut};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::spawn;

use tokio::sync::{broadcast, oneshot, watch};
use tokio::time::timeout;

use wegent_backend_config::{RedisConfig, SocketIoRedisConfig};

use crate::socketio_ack_probe;

/// `AsyncRedisManager`'s channel (`socketio_emit::SOCKETIO_CHANNEL`).
const CHANNEL: &[u8] = b"socketio";
/// Like redis-py, follow RESP lengths without imposing a client-side frame cap.
/// The buffer grows only as bytes arrive.
const MAX_FRAME_BYTES: usize = usize::MAX;
/// In-flight callbacks retained per process.
const MAX_WAITERS: usize = 1024;
/// Per-socket ack-id counters retained per process.
const MAX_SID_COUNTERS: usize = 4096;
/// Connection and authentication budget.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Bounded reconnect budget after one subscription is lost.
const MAX_RECONNECT_ATTEMPTS: u32 = 5;
const RECONNECT_BASE_DELAY: Duration = Duration::from_secs(1);
const MAX_RECONNECT_DELAY: Duration = Duration::from_secs(30);

type Peer = (String, String);

#[derive(Default)]
struct ClosedRoutes {
    peers: HashMap<Peer, Instant>,
    reject_until: Option<Instant>,
}

impl ClosedRoutes {
    fn prune(&mut self, now: Instant) {
        self.peers.retain(|_, expires| *expires > now);
        if self.reject_until.is_some_and(|expires| expires <= now) {
            self.reject_until = None;
        }
    }

    fn remember(&mut self, peer: Peer, retention: Duration, now: Instant) {
        self.prune(now);
        let expires = now + retention;
        if self.peers.len() >= MAX_SID_COUNTERS && !self.peers.contains_key(&peer) {
            // Do not evict an unexpired fence and accidentally admit its stale route.
            self.reject_until = Some(self.reject_until.map_or(expires, |old| old.max(expires)));
        } else {
            self.peers
                .entry(peer)
                .and_modify(|old| *old = (*old).max(expires))
                .or_insert(expires);
        }
    }

    fn rejects(&self, sid: &str, namespace: &str, now: Instant) -> bool {
        // Prune on insertion only. Registration holds the shared waiter lock.
        self.reject_until.is_some_and(|expires| expires > now)
            || self
                .peers
                .get(&(sid.to_owned(), namespace.to_owned()))
                .is_some_and(|expires| *expires > now)
    }
}

/// Watches transport changes while an asynchronous route lookup is in progress.
pub struct RouteGuard(broadcast::Receiver<Peer>);

type CallbackKey = (String, String, u64);

/// How callback registration and waiting react to a peer-close advisory.
///
/// The Source's `AsyncRedisManager` ignores adapter messages whose method it
/// does not know, so a pending `sio.call` keeps waiting for its acknowledgement
/// after a peer-close advisory. Rust runtime peers consume the advisory to
/// fail their own calls fast; a source-mirrored call opts out instead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PeerClosePolicy {
    /// Cancel the pending call when its peer closes.
    Cancel,
    /// Keep waiting for the acknowledgement, matching the Source adapter.
    Ignore,
}

struct Waiter {
    sender: oneshot::Sender<Value>,
    peer_close: PeerClosePolicy,
}

impl Waiter {
    fn new(sender: oneshot::Sender<Value>, peer_close: PeerClosePolicy) -> Self {
        Self { sender, peer_close }
    }
}

type Waiters = Mutex<HashMap<CallbackKey, Waiter>>;
/// Receives adapter `emit` messages so the local Socket.IO sessions can deliver
/// them to their rooms.
pub type EmitSink = Arc<dyn Fn(Value) + Send + Sync>;

/// A failed Socket.IO RPC round trip.
#[derive(Debug)]
pub enum RpcError {
    /// The subscriber is not running or the waiter table is full.
    Unavailable(String),
    /// The peer did not answer within the source timeout.
    Timeout,
    /// The subscription or target transport closed while the call was pending.
    Closed,
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(reason) => write!(formatter, "{reason}"),
            Self::Timeout => write!(formatter, "timed out"),
            Self::Closed => write!(formatter, "connection closed"),
        }
    }
}

impl std::error::Error for RpcError {}

/// The process-lifetime Socket.IO subscription and its callback waiters.
pub struct SocketIoRpc {
    waiters: Arc<Waiters>,
    closed: broadcast::Sender<Peer>,
    closed_routes: Arc<Mutex<ClosedRoutes>>,
    emit_sink: Arc<Mutex<Option<EmitSink>>>,
    /// `base_manager._generate_ack_id`: one `itertools.count(1)` per socket
    /// id, dropped when the socket goes away.
    next_ids: Mutex<HashMap<String, u64>>,
    /// The callbacks this process issued and still awaits, keyed by sender
    /// identity plus session. The callback sequencer reads it to decide which
    /// completions are worth holding back for a locally registered earlier id.
    in_flight: Arc<crate::callback_sequencer::InFlightRegistry>,
    ack_failures: Arc<AtomicU8>,
    pending_probe: Mutex<Option<(Duration, watch::Receiver<bool>)>>,
    /// Dropping the last sender stops the subscription and probe workers.
    shutdown: watch::Sender<bool>,
}

impl SocketIoRpc {
    /// Start the subscriber worker from the application's Redis configuration.
    ///
    /// Called once from application startup; the worker is initialization-owned
    /// and retries a bounded number of times before giving up.
    #[must_use]
    pub fn start(config: &RedisConfig) -> Arc<Self> {
        Self::start_subscriber(config, None)
    }

    /// Start the subscription and monitor its round-trip callback path when
    /// a Redis publisher is installed.
    pub fn start_with_ack_probe(
        config: &RedisConfig,
        probe: Option<(SocketIoRedisConfig, RedisService)>,
    ) -> Arc<Self> {
        let rpc = Self::start_subscriber(config, probe.as_ref().map(|(options, _)| *options));
        if let Some((_, redis)) = probe {
            rpc.start_ack_probe(&redis);
        }
        rpc
    }

    /// Subscribe immediately, retaining the current subscription state until
    /// the application is ready for the first round-trip probe.
    #[must_use]
    pub fn start_subscriber(
        config: &RedisConfig,
        options: Option<SocketIoRedisConfig>,
    ) -> Arc<Self> {
        let waiters: Arc<Waiters> = Arc::new(Mutex::new(HashMap::new()));
        let emit_sink: Arc<Mutex<Option<EmitSink>>> = Arc::new(Mutex::new(None));
        let (shutdown, receiver) = watch::channel(false);
        let (subscribed, subscription) = watch::channel(false);
        let endpoint = Endpoint {
            host: config.host.clone(),
            port: config.port,
            db: config.db,
            password: config.password.clone(),
            listener_timeout: options.map(|config| config.socket_timeout),
            connect_timeout: options.map_or(CONNECT_TIMEOUT, |config| config.connect_timeout),
        };
        let (closed, _) = broadcast::channel(MAX_WAITERS);
        let worker_closed = closed.clone();
        let closed_routes = Arc::new(Mutex::new(ClosedRoutes::default()));
        let worker_routes = closed_routes.clone();
        let worker_waiters = Arc::clone(&waiters);
        let worker_sink = Arc::clone(&emit_sink);
        // Keep the reader on the shared multi-threaded runtime. A separate
        // single-threaded reader competes for the CPU with the startup work a
        // loaded process runs; the work-stealing runtime schedules the reader
        // task as soon as any worker is free, so the subscription keeps
        // draining while concurrent startup and background work executes.
        // Subscription, callback, emit and host-filtering semantics are
        // unchanged.
        spawn(run(
            worker_waiters,
            worker_closed,
            worker_routes,
            worker_sink,
            endpoint,
            receiver,
            subscribed,
        ));
        Arc::new(Self {
            waiters,
            closed,
            closed_routes,
            emit_sink,
            next_ids: Mutex::new(HashMap::new()),
            in_flight: crate::callback_sequencer::InFlightRegistry::shared(),
            ack_failures: Arc::default(),
            pending_probe: Mutex::new(
                options.map(|config| (config.ack_probe_interval, subscription)),
            ),
            shutdown,
        })
    }

    /// Start at most one probe loop, even if startup is called twice.
    pub fn start_ack_probe(self: &Arc<Self>, redis: &RedisService) {
        let rpc = Arc::clone(self);
        let redis = redis.clone();
        spawn(async move {
            let worker = match rpc.prepare_ack_probe(&redis).await {
                Ok(Some(worker)) => worker,
                Ok(None) => return,
                Err(error) => {
                    rpc.ack_failures
                        .store(socketio_ack_probe::FAILURE_THRESHOLD, Ordering::Relaxed);
                    tracing::error!(%error, "Could not start the Socket.IO ACK probe");
                    return;
                }
            };
            // Only the application owns the subscriber for the life of the loop.
            drop(rpc);
            worker.await;
        });
    }

    /// Bind the manager before any background publisher runs. Capture the
    /// same registered owner for the probe without starting its Redis traffic.
    pub async fn prepare_ack_probe(
        self: &Arc<Self>,
        redis: &RedisService,
    ) -> std::io::Result<Option<impl Future<Output = ()> + Send + 'static + use<>>> {
        let Some((interval, subscription)) = self.pending_probe.lock().expect("probe lock").take()
        else {
            return Ok(None);
        };
        let worker = socketio_ack_probe::run(
            Arc::downgrade(self),
            Arc::clone(&self.ack_failures),
            redis.clone(),
            interval,
            subscription,
            self.shutdown.subscribe(),
        );
        crate::socketio_emit::initialize_manager_id().await?;
        Ok(Some(worker))
    }

    /// The most recent callback probe state, without a Redis request.
    #[must_use]
    pub fn ack_ready(&self) -> bool {
        socketio_ack_probe::is_ready(&self.ack_failures)
    }

    /// Installs the adapter `emit` receiver for local session delivery.
    pub fn set_emit_sink(&self, sink: EmitSink) {
        if let Ok(mut slot) = self.emit_sink.lock() {
            *slot = Some(sink);
        }
    }

    /// The in-flight callback registry shared with the callback sequencer.
    #[must_use]
    pub fn in_flight(&self) -> Arc<crate::callback_sequencer::InFlightRegistry> {
        Arc::clone(&self.in_flight)
    }

    /// Register one callback waiter before its `emit` is published.
    pub fn begin(&self, sid: &str, namespace: &str) -> Result<SocketIoCall, RpcError> {
        self.begin_inner(sid, namespace, None, PeerClosePolicy::Cancel)
    }

    /// Register a call that ignores `runtime_peer_closed` advisories.
    ///
    /// The Python adapter ignores adapter methods it does not know, including
    /// advisories received before `sio.call` registers the callback.
    /// Source-compatible dispatch still publishes and waits for its acknowledgement.
    pub fn begin_ignoring_peer_close(
        &self,
        sid: &str,
        namespace: &str,
    ) -> Result<SocketIoCall, RpcError> {
        self.begin_inner(sid, namespace, None, PeerClosePolicy::Ignore)
    }

    /// Start before reading online state, so disconnect cannot race registration.
    pub fn route_guard(&self) -> RouteGuard {
        RouteGuard(self.closed.subscribe())
    }

    /// Register only while the observed route still belongs to a live transport.
    pub fn begin_for_route(
        &self,
        sid: &str,
        namespace: &str,
        guard: &mut RouteGuard,
    ) -> Result<SocketIoCall, RpcError> {
        self.begin_inner(sid, namespace, Some(guard), PeerClosePolicy::Cancel)
    }

    fn begin_inner(
        &self,
        sid: &str,
        namespace: &str,
        guard: Option<&mut RouteGuard>,
        peer_close: PeerClosePolicy,
    ) -> Result<SocketIoCall, RpcError> {
        let id = self.next_callback_id(sid)?;
        let key = (sid.to_string(), namespace.to_string(), id);
        let (sender, receiver) = oneshot::channel();
        {
            let mut waiters = self
                .waiters
                .lock()
                .map_err(|_| RpcError::Unavailable("callback waiter table is poisoned".into()))?;
            if peer_close == PeerClosePolicy::Cancel
                && self
                    .closed_routes
                    .lock()
                    .map_err(|_| RpcError::Unavailable("route fence registry is poisoned".into()))?
                    .rejects(sid, namespace, Instant::now())
            {
                return Err(RpcError::Closed);
            }
            if let Some(guard) = guard {
                loop {
                    match guard.0.try_recv() {
                        Ok((peer, scope)) if peer == sid && scope == namespace => {
                            return Err(RpcError::Closed);
                        }
                        Ok(_) => continue,
                        Err(broadcast::error::TryRecvError::Empty) => break,
                        Err(_) => return Err(RpcError::Closed),
                    }
                }
            }
            if waiters.len() >= MAX_WAITERS {
                return Err(RpcError::Unavailable(
                    "too many pending Socket.IO callbacks".into(),
                ));
            }
            waiters.insert(key.clone(), Waiter::new(sender, peer_close));
        }
        Ok(SocketIoCall {
            key,
            id,
            receiver,
            waiters: Arc::clone(&self.waiters),
        })
    }

    /// Deliver an acknowledgement to a waiter owned by this process.
    ///
    /// `async_pubsub_manager.py::_return_callback` returns the callback
    /// locally when the emitting host is this host and only publishes
    /// `{"method": "callback", ...}` for another host. Resolving the local
    /// waiter directly keeps the adapter channel free of a frame the source
    /// never sends; the caller publishes only when this returns `false`.
    pub fn deliver_local(&self, sid: &str, namespace: &str, id: u64, args: &Value) -> bool {
        let Ok(mut waiters) = self.waiters.lock() else {
            return false;
        };
        let key = (sid.to_string(), namespace.to_string(), id);
        let Some(waiter) = waiters.remove(&key) else {
            return false;
        };
        // A dropped receiver means the caller already timed out; the waiter is
        // still ours, so the frame must not be published for someone else.
        let _ = waiter.sender.send(args.clone());
        true
    }

    /// End calls for a disconnected transport without touching a replacement SID.
    pub fn disconnect(&self, sid: &str, namespace: &str, retention: Duration) {
        close_peer(
            &self.waiters,
            &self.closed,
            &self.closed_routes,
            sid,
            namespace,
            retention,
        );
    }

    /// `_generate_ack_id`: the next ack id of one socket, counting from 1.
    ///
    /// The counter is per socket id, so a fresh socket always starts at 1 no
    /// matter how many calls the process has made elsewhere. Counters of
    /// sockets with no pending call are dropped before the table grows past
    /// [`MAX_SID_COUNTERS`], which is also where a disconnected socket's
    /// counter (deleted by the source on disconnect) is released.
    fn next_callback_id(&self, sid: &str) -> Result<u64, RpcError> {
        let mut counters = self
            .next_ids
            .lock()
            .map_err(|_| RpcError::Unavailable("callback id counter table is poisoned".into()))?;
        if !counters.contains_key(sid) && counters.len() >= MAX_SID_COUNTERS {
            let active = self
                .waiters
                .lock()
                .map_err(|_| RpcError::Unavailable("callback waiter table is poisoned".into()))?
                .keys()
                .map(|(waiter_sid, _, _)| waiter_sid.clone())
                .collect::<std::collections::HashSet<_>>();
            counters.retain(|candidate, _| {
                candidate == socketio_ack_probe::sid() || active.contains(candidate)
            });
            if counters.len() >= MAX_SID_COUNTERS {
                return Err(RpcError::Unavailable(
                    "too many Socket.IO callback id counters".into(),
                ));
            }
        }
        let next = counters.entry(sid.to_owned()).or_insert(1);
        let id = *next;
        *next = next.checked_add(1).unwrap_or(1);
        Ok(id)
    }
}

/// One in-flight Socket.IO call; dropping it removes the waiter.
pub struct SocketIoCall {
    key: CallbackKey,
    id: u64,
    receiver: oneshot::Receiver<Value>,
    waiters: Arc<Waiters>,
}

impl SocketIoCall {
    /// The callback id carried in the `emit` message.
    #[must_use]
    pub fn id(&self) -> u64 {
        self.id
    }

    /// The process probe has one deadline covering both publish and receipt.
    pub(crate) async fn receive_probe(mut self) -> Result<Value, RpcError> {
        (&mut self.receiver).await.map_err(|_| RpcError::Closed)
    }

    /// Await the acknowledgement's positional arguments.
    pub async fn wait(mut self, deadline: Duration) -> Result<Value, RpcError> {
        match tokio::time::timeout(deadline, &mut self.receiver).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => Err(RpcError::Closed),
            Err(_) => Err(RpcError::Timeout),
        }
    }
}

impl Drop for SocketIoCall {
    fn drop(&mut self) {
        if let Ok(mut waiters) = self.waiters.lock() {
            waiters.remove(&self.key);
        }
    }
}

struct Endpoint {
    host: String,
    port: u16,
    db: i64,
    password: Option<String>,
    listener_timeout: Option<Duration>,
    connect_timeout: Duration,
}

fn close_peer(
    waiters: &Waiters,
    closed: &broadcast::Sender<Peer>,
    closed_routes: &Mutex<ClosedRoutes>,
    sid: &str,
    namespace: &str,
    retention: Duration,
) {
    if let Ok(mut waiters) = waiters.lock() {
        // Source-mirrored calls ignore the advisory and keep waiting for their
        // acknowledgement, exactly like the Python adapter ignoring an unknown
        // adapter method.
        waiters.retain(|(peer, scope, _), waiter| {
            peer != sid || scope != namespace || waiter.peer_close == PeerClosePolicy::Ignore
        });
        if let Ok(mut routes) = closed_routes.lock() {
            routes.remember(
                (sid.to_owned(), namespace.to_owned()),
                retention,
                Instant::now(),
            );
        }
        let _ = closed.send((sid.to_owned(), namespace.to_owned()));
    }
}

async fn run(
    waiters: Arc<Waiters>,
    closed: broadcast::Sender<Peer>,
    closed_routes: Arc<Mutex<ClosedRoutes>>,
    emit_sink: Arc<Mutex<Option<EmitSink>>>,
    endpoint: Endpoint,
    mut shutdown: watch::Receiver<bool>,
    subscribed: watch::Sender<bool>,
) {
    let mut attempts = 0_u32;
    loop {
        let outcome = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
                continue;
            }
            outcome = subscribe_and_read(&endpoint, &waiters, &closed, &closed_routes, &emit_sink, &subscribed) => outcome,
        };
        let was_subscribed = subscribed.send_replace(false);
        if was_subscribed && endpoint.listener_timeout.is_some() {
            attempts = 0;
        }
        match outcome {
            Ok(()) => attempts = 0,
            Err(error) => {
                attempts = attempts.saturating_add(1);
                tracing::warn!(%error, attempts, "Socket.IO Redis subscription ended");
            }
        }
        fail_waiters(&waiters);
        if *shutdown.borrow()
            || (endpoint.listener_timeout.is_none() && attempts >= MAX_RECONNECT_ATTEMPTS)
        {
            if attempts >= MAX_RECONNECT_ATTEMPTS {
                tracing::error!(
                    attempts,
                    "Socket.IO Redis subscription stopped after its reconnect budget"
                );
            }
            return;
        }
        let delay = RECONNECT_BASE_DELAY
            .saturating_mul(1_u32 << attempts.saturating_sub(1).min(5))
            .min(MAX_RECONNECT_DELAY);
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
            }
            () = tokio::time::sleep(delay) => {}
        }
    }
}

/// Fail every pending call so request handlers do not wait for their full
/// timeout after the subscription is gone.
fn fail_waiters(waiters: &Waiters) {
    if let Ok(mut waiters) = waiters.lock() {
        waiters.clear();
    }
}

async fn subscribe_and_read(
    endpoint: &Endpoint,
    waiters: &Waiters,
    closed: &broadcast::Sender<Peer>,
    closed_routes: &Mutex<ClosedRoutes>,
    emit_sink: &Mutex<Option<EmitSink>>,
    subscribed: &watch::Sender<bool>,
) -> anyhow::Result<()> {
    let mut stream = timeout(
        endpoint.connect_timeout,
        TcpStream::connect((endpoint.host.as_str(), endpoint.port)),
    )
    .await
    .map_err(|_| anyhow::anyhow!("Redis subscription connect timed out"))??;
    stream.set_nodelay(true).ok();

    match endpoint.listener_timeout {
        Some(limit) => timeout(limit, subscribe(&mut stream, endpoint)).await??,
        None => subscribe(&mut stream, endpoint).await?,
    }

    let mut buffer = BytesMut::with_capacity(8 * 1024);
    let mut chunk = [0_u8; 8 * 1024];
    loop {
        let read = match endpoint.listener_timeout {
            Some(limit) => timeout(limit, stream.read(&mut chunk)).await??,
            None => stream.read(&mut chunk).await?,
        };
        if read == 0 {
            return Err(anyhow::anyhow!("Redis subscription connection closed"));
        }
        buffer.extend_from_slice(&chunk[..read]);
        drain_subscription(&mut buffer, MAX_FRAME_BYTES, |value| {
            if is_subscription_confirmation(&value) {
                subscribed.send_replace(true);
            } else {
                dispatch(value, waiters, closed, closed_routes, emit_sink);
            }
        })?;
    }
}

/// Parse directly from the accumulated allocation. A fragmented bulk string
/// can span thousands of reads, so copying the pending prefix on each read
/// would make the cost quadratic in the payload size.
fn drain_subscription(
    buffer: &mut BytesMut,
    limit: usize,
    mut receive: impl FnMut(brz_redis::types::Value),
) -> anyhow::Result<()> {
    use bytes::Buf;
    let original_capacity = buffer.capacity();
    let mut pending = std::mem::take(buffer).freeze();
    while !pending.is_empty() {
        match parse_reply(&pending)? {
            ParseResult::Complete { value, consumed } => {
                anyhow::ensure!(
                    consumed <= limit,
                    "Redis subscription frame exceeded {limit} bytes"
                );
                pending.advance(consumed);
                receive(value);
            }
            ParseResult::Incomplete => {
                anyhow::ensure!(
                    pending.len() < limit,
                    "Redis subscription frame exceeded {limit} bytes"
                );
                break;
            }
        }
    }
    let remaining = BytesMut::from(pending);
    // Release a large backing allocation once only a small tail remains.
    *buffer = if original_capacity > 1024 * 1024 && remaining.len() <= 8192 {
        BytesMut::from(remaining.as_ref())
    } else {
        remaining
    };
    Ok(())
}

async fn subscribe(stream: &mut TcpStream, endpoint: &Endpoint) -> anyhow::Result<()> {
    if let Some(password) = endpoint.password.as_deref() {
        write_command(stream, &[b"AUTH", password.as_bytes()]).await?;
        expect_ok(stream).await?;
    }
    if endpoint.db != 0 {
        let database = endpoint.db.to_string();
        write_command(stream, &[b"SELECT", database.as_bytes()]).await?;
        expect_ok(stream).await?;
    }
    if let Some(name) = std::env::var("SOCKETIO_REDIS_CLIENT_NAME")
        .ok()
        .filter(|value| !value.is_empty())
    {
        write_command(stream, &[b"CLIENT", b"SETNAME", name.as_bytes()]).await?;
        expect_ok(stream).await?;
    }
    write_command(stream, &[b"SUBSCRIBE", CHANNEL]).await
}

fn is_subscription_confirmation(value: &brz_redis::types::Value) -> bool {
    use brz_redis::types::Value;
    matches!(value, Value::Array(items) if matches!(items.as_slice(),
        [Value::BulkString(action), Value::BulkString(channel), Value::Int(1)]
            if action.as_ref() == b"subscribe" && channel.as_ref() == CHANNEL))
}

async fn write_command(stream: &mut TcpStream, arguments: &[&[u8]]) -> anyhow::Result<()> {
    let mut frame = Vec::with_capacity(64);

    encode_command_slices(arguments.iter().copied(), arguments.len(), &mut frame);
    stream.write_all(&frame).await?;
    stream.flush().await?;
    Ok(())
}

async fn expect_ok(stream: &mut TcpStream) -> anyhow::Result<()> {
    let mut buffer = BytesMut::with_capacity(64);
    let mut chunk = [0_u8; 64];
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Err(anyhow::anyhow!("Redis connection closed during setup"));
        }
        buffer.extend_from_slice(&chunk[..read]);
        let pending = Bytes::copy_from_slice(&buffer);
        if let ParseResult::Complete { value, .. } = parse_reply(&pending)? {
            return match value {
                brz_redis::types::Value::Okay => Ok(()),
                brz_redis::types::Value::SimpleString(_) => Ok(()),
                other => Err(anyhow::anyhow!("Redis setup command failed: {other:?}")),
            };
        }
    }
}

/// Route one inbound adapter frame. `callback` messages addressed to this
/// process resolve their waiter, `emit` messages reach the local Socket.IO
/// sessions, and subscription confirmations are ignored.
fn dispatch(
    value: brz_redis::types::Value,
    waiters: &Waiters,
    closed: &broadcast::Sender<Peer>,
    closed_routes: &Mutex<ClosedRoutes>,
    emit_sink: &Mutex<Option<EmitSink>>,
) {
    let brz_redis::types::Value::Array(items) = value else {
        return;
    };
    let [kind, channel, payload] = items.as_slice() else {
        return;
    };
    if !matches!(kind, brz_redis::types::Value::BulkString(bytes) if bytes.as_ref() == b"message") {
        return;
    }
    if !matches!(channel, brz_redis::types::Value::BulkString(bytes) if bytes.as_ref() == CHANNEL) {
        return;
    }
    let brz_redis::types::Value::BulkString(payload) = payload else {
        return;
    };
    let Ok(message) = serde_json::from_slice::<Value>(payload) else {
        return;
    };
    match message.get("method").and_then(Value::as_str) {
        Some("runtime_peer_closed") => {
            if let (Some(sid), Some(namespace)) =
                (message["sid"].as_str(), message["namespace"].as_str())
                && let Some(retain_ms) = message["retain_ms"]
                    .as_u64()
                    .filter(|value| *value > 0 && *value <= 600_000)
            {
                close_peer(
                    waiters,
                    closed,
                    closed_routes,
                    sid,
                    namespace,
                    Duration::from_millis(retain_ms),
                );
            }
            return;
        }
        Some("callback") => {}
        Some("emit" | "disconnect") => {
            if let Ok(sink) = emit_sink.lock()
                && let Some(sink) = sink.as_ref()
            {
                sink(message);
            }
            return;
        }
        _ => return,
    }
    if !message
        .get("host_id")
        .and_then(Value::as_str)
        .is_some_and(crate::socketio_emit::is_local_host)
    {
        return;
    }
    let (Some(sid), Some(namespace), Some(id)) = (
        message.get("sid").and_then(Value::as_str),
        message.get("namespace").and_then(Value::as_str),
        message.get("id").and_then(Value::as_u64),
    ) else {
        return;
    };
    let Some(args) = message.get("args") else {
        return;
    };
    let key = (sid.to_string(), namespace.to_string(), id);
    let waiter = waiters
        .lock()
        .ok()
        .and_then(|mut waiters| waiters.remove(&key));
    if let Some(waiter) = waiter {
        let _ = waiter.sender.send(args.clone());
    }
}

#[cfg(test)]
mod tests;
