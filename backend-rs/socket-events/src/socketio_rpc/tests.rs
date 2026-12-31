// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_redis::types::Value;

fn registry() -> SocketIoRpc {
    SocketIoRpc {
        waiters: Arc::new(Mutex::new(HashMap::new())),
        closed: broadcast::channel(MAX_WAITERS).0,
        closed_routes: Arc::new(Mutex::new(ClosedRoutes::default())),
        emit_sink: Arc::new(Mutex::new(None)),
        next_ids: Mutex::new(HashMap::new()),
        in_flight: crate::callback_sequencer::InFlightRegistry::shared(),
        ack_failures: Arc::default(),
        pending_probe: Mutex::default(),
        shutdown: watch::channel(false).0,
    }
}

fn push(json: &str) -> Value {
    Value::Array(vec![
        Value::BulkString(Bytes::from_static(b"message")),
        Value::BulkString(Bytes::from_static(b"socketio")),
        Value::BulkString(Bytes::from(json.to_owned())),
    ])
}

fn no_sink() -> Mutex<Option<EmitSink>> {
    Mutex::new(None)
}

#[test]
fn adapter_emits_reach_the_registered_sink() {
    let waiters: Waiters = Mutex::new(HashMap::new());
    let seen: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&seen);
    let sink: Mutex<Option<EmitSink>> = Mutex::new(Some(Arc::new(move |message| {
        captured.lock().unwrap().push(message)
    })));
    dispatch(
        push(
            r#"{"method":"emit","event":"device:online","data":[{"device_id":"d"}],"namespace":"/chat","room":"user:1"}"#,
        ),
        &waiters,
        &broadcast::channel(MAX_WAITERS).0,
        &Mutex::new(ClosedRoutes::default()),
        &sink,
    );
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert_eq!(seen.lock().unwrap()[0]["event"], "device:online");
}

#[test]
fn callback_frames_are_routed_to_the_matching_waiter() {
    let waiters: Waiters = Mutex::new(HashMap::new());
    let (sender, mut receiver) = oneshot::channel();
    waiters.lock().unwrap().insert(
        ("sid".into(), "/local-executor".into(), 7),
        Waiter::new(sender, PeerClosePolicy::Cancel),
    );
    dispatch(
        push(&format!(
            r#"{{"method":"callback","host_id":"{}","sid":"sid","namespace":"/local-executor","id":7,"args":[{{"success":false}}]}}"#,
            crate::socketio_emit::host_id()
        )),
        &waiters,
        &broadcast::channel(MAX_WAITERS).0,
        &Mutex::new(ClosedRoutes::default()),
        &no_sink(),
    );
    assert_eq!(
        receiver.try_recv().unwrap(),
        serde_json::json!([{"success": false}])
    );
    assert!(waiters.lock().unwrap().is_empty());
}

#[test]
fn foreign_callbacks_and_other_channels_are_ignored() {
    let waiters: Waiters = Mutex::new(HashMap::new());
    let (sender, mut receiver) = oneshot::channel();
    waiters.lock().unwrap().insert(
        ("sid".into(), "/local-executor".into(), 1),
        Waiter::new(sender, PeerClosePolicy::Cancel),
    );
    dispatch(
        push(
            r#"{"method":"callback","host_id":"00000000000000000000000000000000","sid":"sid","namespace":"/local-executor","id":1,"args":[]}"#,
        ),
        &waiters,
        &broadcast::channel(MAX_WAITERS).0,
        &Mutex::new(ClosedRoutes::default()),
        &no_sink(),
    );
    assert!(receiver.try_recv().is_err());
    assert_eq!(waiters.lock().unwrap().len(), 1);
    dispatch(
        Value::Array(vec![
            Value::BulkString(Bytes::from_static(b"message")),
            Value::BulkString(Bytes::from_static(b"other")),
            Value::BulkString(Bytes::from_static(b"{}")),
        ]),
        &waiters,
        &broadcast::channel(MAX_WAITERS).0,
        &Mutex::new(ClosedRoutes::default()),
        &no_sink(),
    );
    assert_eq!(waiters.lock().unwrap().len(), 1);
}

#[test]
fn dropping_a_call_removes_its_waiter() {
    let rpc = registry();
    let call = rpc.begin("sid", "/local-executor").unwrap();
    assert_eq!(call.id(), 1);
    assert_eq!(rpc.waiters.lock().unwrap().len(), 1);
    drop(call);
    assert!(rpc.waiters.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_local_ack_resolves_the_waiter() {
    let rpc = registry();
    let call = rpc.begin("sid-1", "/local-executor").unwrap();
    let id = call.id();
    assert!(rpc.deliver_local("sid-1", "/local-executor", id, &serde_json::json!(["ok"])));
    assert_eq!(
        call.wait(Duration::from_secs(1)).await.unwrap(),
        serde_json::json!(["ok"])
    );
}

#[tokio::test]
async fn an_unknown_callback_is_not_delivered_locally() {
    let rpc = registry();
    assert!(!rpc.deliver_local("sid-1", "/local-executor", 1, &serde_json::json!([])));
}

#[tokio::test]
async fn disconnect_closes_only_old_session_calls_and_rejects_late_ack() {
    let rpc = registry();
    let old = rpc.begin("old", "/local-executor").unwrap();
    let old_id = old.id();
    let replacement = rpc.begin("new", "/local-executor").unwrap();
    let other_namespace = rpc.begin("old", "/chat").unwrap();
    rpc.disconnect("old", "/local-executor", Duration::from_secs(90));
    assert_eq!(rpc.waiters.lock().unwrap().len(), 2);
    assert!(matches!(
        old.wait(Duration::from_secs(1)).await,
        Err(RpcError::Closed)
    ));
    assert!(!rpc.deliver_local(
        "old",
        "/local-executor",
        old_id,
        &serde_json::json!(["late"])
    ));
    for (sid, namespace, call) in [
        ("new", "/local-executor", replacement),
        ("old", "/chat", other_namespace),
    ] {
        assert!(rpc.deliver_local(sid, namespace, call.id(), &serde_json::json!(["ok"])));
        assert_eq!(
            call.wait(Duration::from_secs(1)).await.unwrap(),
            serde_json::json!(["ok"])
        );
    }
}

#[test]
fn disconnected_route_cannot_register_a_late_waiter() {
    let rpc = registry();
    let mut route = rpc.route_guard();
    let old = rpc.begin("old", "/local-executor").unwrap();
    rpc.disconnect("old", "/local-executor", Duration::from_secs(90));
    drop(old);
    assert!(matches!(
        rpc.begin_for_route("old", "/local-executor", &mut route),
        Err(RpcError::Closed)
    ));
    assert!(rpc.begin("replacement", "/local-executor").is_ok());
}

#[tokio::test]
async fn adapter_disconnect_reaches_a_different_process_registry() {
    let caller = registry();
    let socket_host = registry();
    let old = caller.begin("old", "/local-executor").unwrap();
    let old_id = old.id();
    let replacement = caller.begin("new", "/local-executor").unwrap();
    socket_host.disconnect("old", "/local-executor", Duration::from_secs(90));
    assert_eq!(caller.waiters.lock().unwrap().len(), 2);
    dispatch(
        push(
            r#"{"method":"runtime_peer_closed","sid":"old","namespace":"/local-executor","host_id":"another-process","retain_ms":90000}"#,
        ),
        &caller.waiters,
        &caller.closed,
        &caller.closed_routes,
        &no_sink(),
    );
    assert!(matches!(
        old.wait(Duration::from_secs(1)).await,
        Err(RpcError::Closed)
    ));
    assert!(!caller.deliver_local(
        "old",
        "/local-executor",
        old_id,
        &serde_json::json!(["late"])
    ));
    assert!(caller.deliver_local(
        "new",
        "/local-executor",
        replacement.id(),
        &serde_json::json!(["ok"])
    ));
    assert!(replacement.wait(Duration::from_secs(1)).await.is_ok());
}

#[tokio::test]
async fn a_source_call_ignores_a_peer_close_and_later_accepts_its_acknowledgement() {
    let rpc = registry();
    let tolerant = rpc
        .begin_ignoring_peer_close("sid", "/local-executor")
        .unwrap();
    let id = tolerant.id();
    let rust_call = rpc.begin("sid", "/local-executor").unwrap();
    dispatch(
        push(
            r#"{"method":"runtime_peer_closed","sid":"sid","namespace":"/local-executor","host_id":"another-process","retain_ms":90000}"#,
        ),
        &rpc.waiters,
        &rpc.closed,
        &rpc.closed_routes,
        &no_sink(),
    );
    // Rust runtime calls still fail fast; the Source-mirrored call keeps
    // waiting for the device acknowledgement.
    assert!(matches!(
        rust_call.wait(Duration::from_millis(1)).await,
        Err(RpcError::Closed)
    ));
    assert!(rpc.deliver_local("sid", "/local-executor", id, &serde_json::json!(["ok"])));
    assert_eq!(
        tolerant.wait(Duration::from_secs(1)).await.unwrap(),
        serde_json::json!(["ok"])
    );
}

#[tokio::test]
async fn source_calls_survive_a_peer_close_and_reach_their_timeout() {
    let rpc = registry();
    let first = rpc
        .begin_ignoring_peer_close("sid", "/local-executor")
        .unwrap();
    let second = rpc
        .begin_ignoring_peer_close("sid", "/local-executor")
        .unwrap();
    dispatch(
        push(
            r#"{"method":"runtime_peer_closed","sid":"sid","namespace":"/local-executor","host_id":"another-process","retain_ms":90000}"#,
        ),
        &rpc.waiters,
        &rpc.closed,
        &rpc.closed_routes,
        &no_sink(),
    );
    assert!(matches!(
        rpc.begin("sid", "/local-executor"),
        Err(RpcError::Closed)
    ));
    let late = rpc
        .begin_ignoring_peer_close("sid", "/local-executor")
        .unwrap();
    // Source calls already waiting or registered after the advisory keep
    // their own acknowledgement deadlines.
    for call in [first, second, late] {
        assert!(matches!(
            call.wait(Duration::from_millis(10)).await,
            Err(RpcError::Timeout)
        ));
    }
}

#[test]
fn closed_peer_rejects_a_lookup_started_after_the_notification() {
    let rpc = registry();
    rpc.disconnect("old", "/local-executor", Duration::from_secs(90));
    let mut late_route = rpc.route_guard();
    assert!(matches!(
        rpc.begin_for_route("old", "/local-executor", &mut late_route),
        Err(RpcError::Closed)
    ));
    assert!(
        rpc.begin_for_route("new", "/local-executor", &mut late_route)
            .is_ok()
    );
}

#[test]
fn a_route_read_spanning_fence_expiry_keeps_its_disconnect_event() {
    let rpc = registry();
    let mut route = rpc.route_guard();
    rpc.disconnect("old", "/local-executor", Duration::from_secs(90));
    rpc.closed_routes
        .lock()
        .unwrap()
        .prune(Instant::now() + Duration::from_secs(91));
    assert!(matches!(
        rpc.begin_for_route("old", "/local-executor", &mut route),
        Err(RpcError::Closed)
    ));
}

#[test]
fn a_route_fence_expires_without_another_disconnect() {
    let now = Instant::now();
    let mut routes = ClosedRoutes::default();
    let ttl = Duration::from_secs(90);
    routes.remember(("0".into(), "/local-executor".into()), ttl, now);
    assert!(routes.rejects("0", "/local-executor", now));
    assert!(!routes.rejects("1", "/local-executor", now));
    assert!(!routes.rejects("0", "/local-executor", now + ttl));
}

#[test]
fn route_fences_are_bounded_without_evicting_live_fences() {
    let now = Instant::now();
    let mut routes = ClosedRoutes::default();
    for index in 0..=MAX_SID_COUNTERS {
        routes.remember(
            (index.to_string(), "/local-executor".into()),
            Duration::from_secs(90),
            now,
        );
    }
    assert_eq!(routes.peers.len(), MAX_SID_COUNTERS);
    assert!(routes.rejects("0", "/local-executor", now));
    assert!(routes.rejects("overflow", "/local-executor", now));
    assert!(!routes.rejects("new", "/local-executor", now + Duration::from_secs(91)));
}

#[test]
fn callback_ids_are_allocated_per_socket() {
    let rpc = registry();
    // Every fresh socket starts at 1, independent of the calls other
    // sockets already made in this process.
    assert_eq!(rpc.begin("a", "/n").unwrap().id(), 1);
    assert_eq!(rpc.begin("a", "/n").unwrap().id(), 2);
    assert_eq!(rpc.begin("b", "/n").unwrap().id(), 1);
    assert_eq!(rpc.begin("a", "/n").unwrap().id(), 3);
    assert_eq!(rpc.begin("b", "/n").unwrap().id(), 2);
}

#[test]
fn idle_probe_keeps_its_callback_sequence_when_old_socket_counters_are_pruned() {
    let rpc = registry();
    let sid = socketio_ack_probe::sid();
    assert_eq!(rpc.begin(sid, "/").unwrap().id(), 1);
    for index in 0..MAX_SID_COUNTERS {
        drop(rpc.begin(&index.to_string(), "/").unwrap());
    }
    let probe = rpc.begin(sid, "/").unwrap();
    assert_eq!(probe.id(), 2);
    assert!(!rpc.deliver_local(sid, "/", 1, &serde_json::json!([])));
}

/// The startup-owned subscription reader owns the real socket: it
/// subscribes, reads a pushed callback frame, and wakes a waiter registered
/// on the caller's runtime. A fixed callback id keeps the frame
/// deterministic.
#[tokio::test]
async fn the_subscription_reader_serves_pushed_callbacks() {
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let (release, released) = oneshot::channel::<()>();
    let host = crate::socketio_emit::host_id().to_owned();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut received = [0_u8; 256];
        // Drain the SUBSCRIBE command before confirming it.
        let _ = socket.read(&mut received).await.unwrap();
        socket
            .write_all(b"*3\r\n$9\r\nsubscribe\r\n$8\r\nsocketio\r\n:1\r\n")
            .await
            .unwrap();
        socket.flush().await.unwrap();
        let _ = released.await;
        let payload = format!(
            r#"{{"method":"callback","host_id":"{host}","sid":"sid","namespace":"/local-executor","id":1,"args":[{{"success":true}}]}}"#
        );
        let frame = format!(
            "*3\r\n$7\r\nmessage\r\n$8\r\nsocketio\r\n${}\r\n{payload}\r\n",
            payload.len()
        );
        socket.write_all(frame.as_bytes()).await.unwrap();
        socket.flush().await.unwrap();
        // Keep the subscription open until the reader shuts down.
        while socket.read(&mut received).await.is_ok_and(|read| read > 0) {}
    });

    let config = RedisConfig {
        host: std::net::Ipv4Addr::LOCALHOST.to_string(),
        port,
        db: 0,
        password: None,
        slave: None,
    };
    let rpc = SocketIoRpc::start(&config);
    let call = rpc.begin("sid", "/local-executor").unwrap();
    let _ = release.send(());
    let args = call.wait(Duration::from_secs(5)).await.unwrap();
    assert_eq!(args, serde_json::json!([{"success": true}]));
    drop(rpc);
}

#[test]
fn fragmented_large_subscription_preserves_the_following_frame() {
    let size = 24 * 1024 * 1024;
    let header = format!("*3\r\n$7\r\nmessage\r\n$8\r\nsocketio\r\n${size}\r\n");
    let mut buf = BytesMut::from(header.as_bytes());
    let chunk = [b'a'; 8192];
    for _ in 0..size / chunk.len() {
        buf.extend_from_slice(&chunk);
        drain_subscription(&mut buf, MAX_FRAME_BYTES, |_| panic!("incomplete frame")).unwrap();
    }
    buf.extend_from_slice(b"\r\n:4");
    let mut lengths = Vec::new();
    drain_subscription(&mut buf, MAX_FRAME_BYTES, |value| {
        let Value::Array(items) = value else {
            panic!("not an array")
        };
        let Value::BulkString(body) = &items[2] else {
            panic!("missing body")
        };
        lengths.push(body.len());
    })
    .unwrap();
    assert_eq!(lengths, [size]);
    assert_eq!(buf.as_ref(), b":4");
    assert!(buf.capacity() <= 8192);
    buf.extend_from_slice(b"2\r\n");
    drain_subscription(&mut buf, MAX_FRAME_BYTES, |v| {
        assert!(matches!(v, Value::Int(42)))
    })
    .unwrap();
    assert!(buf.is_empty());
}

#[test]
fn subscription_limit_is_per_frame_even_when_reads_are_coalesced() {
    let mut buf = BytesMut::from(&b":1\r\n:2\r\n"[..]);
    let mut count = 0;
    drain_subscription(&mut buf, 4, |_| count += 1).unwrap();
    assert_eq!(count, 2);
    for frame in [b":123".as_slice(), b":123\r\n"] {
        let mut buf = BytesMut::from(frame);
        assert!(drain_subscription(&mut buf, 4, |_| panic!("oversized frame")).is_err());
    }
}

#[tokio::test]
async fn delayed_probe_uses_existing_subscription_and_waits_for_its_callback() {
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    let config = RedisConfig {
        host: address.ip().to_string(),
        port: address.port(),
        db: 0,
        password: None,
        slave: None,
    };
    let limit = Duration::from_secs(2);
    let rpc = SocketIoRpc::start_subscriber(
        &config,
        Some(SocketIoRedisConfig {
            socket_timeout: limit,
            connect_timeout: limit,
            ack_probe_interval: Duration::from_millis(10),
        }),
    );
    let (mut reader, _) = timeout(limit, listener.accept()).await.unwrap().unwrap();
    const SUBSCRIBE: &[u8] = b"*2\r\n$9\r\nSUBSCRIBE\r\n$8\r\nsocketio\r\n";
    let mut command = [0; SUBSCRIBE.len()];
    timeout(limit, reader.read_exact(&mut command))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(command, SUBSCRIBE);
    reader
        .write_all(b"*3\r\n$9\r\nsubscribe\r\n$8\r\nsocketio\r\n:1\r\n")
        .await
        .unwrap();

    // Expose published messages to the test so it can send replies on the subscription.
    let (send, mut messages) = tokio::sync::mpsc::channel(4);
    let server = tokio::spawn(async move {
        let mut peers = tokio::task::JoinSet::new();
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let send = send.clone();
            peers.spawn(async move {
                let mut buf = BytesMut::new();
                while stream.read_buf(&mut buf).await.unwrap() != 0 {
                    while let ParseResult::Complete { value, consumed } =
                        parse_reply(&Bytes::copy_from_slice(&buf)).unwrap()
                    {
                        let _ = buf.split_to(consumed);
                        let Value::Array(args) = value else {
                            panic!("expected command")
                        };
                        let reply: &[u8] = match args.as_slice() {
                            [
                                Value::BulkString(cmd),
                                Value::BulkString(channel),
                                Value::BulkString(body),
                            ] if cmd.as_ref() == b"PUBLISH" && channel.as_ref() == CHANNEL => {
                                send.send(body.clone()).await.unwrap();
                                b":1\r\n"
                            }
                            [Value::BulkString(cmd)] if cmd.as_ref() == b"PING" => b"+PONG\r\n",
                            _ => panic!("unexpected probe command"),
                        };
                        stream.write_all(reply).await.unwrap();
                    }
                }
            });
        }
    });
    let service = timeout(limit, RedisService::single(address.to_string()))
        .await
        .unwrap()
        .unwrap();
    let probe = rpc.prepare_ack_probe(&service).await.unwrap().unwrap();
    assert!(rpc.prepare_ack_probe(&service).await.unwrap().is_none());
    let early = crate::socketio_emit::emit_message("chat:error", "[]", "/chat", "task:7");
    let early: serde_json::Value = serde_json::from_str(&early).unwrap();
    assert!(
        timeout(Duration::from_millis(30), messages.recv())
            .await
            .is_err()
    );
    spawn(probe);
    for id in 1..=2 {
        let body = timeout(limit, messages.recv()).await.unwrap().unwrap();
        let callback: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(early["host_id"], callback["host_id"]);
        assert_eq!(
            callback,
            serde_json::json!({
                "method": "callback", "host_id": crate::socketio_emit::host_id(),
                "sid": socketio_ack_probe::sid(), "namespace": "/", "id": id, "args": [],
            })
        );
        assert!(
            timeout(Duration::from_millis(30), messages.recv())
                .await
                .is_err()
        );
        let header = format!(
            "*3\r\n$7\r\nmessage\r\n$8\r\nsocketio\r\n${}\r\n",
            body.len()
        );
        reader.write_all(header.as_bytes()).await.unwrap();
        reader.write_all(&body).await.unwrap();
        reader.write_all(b"\r\n").await.unwrap();
    }
    drop(rpc);
    server.abort();
}
