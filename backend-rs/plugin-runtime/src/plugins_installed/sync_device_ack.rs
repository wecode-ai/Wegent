// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The capability-acknowledgement wait of the device sync dispatch.

use super::*;

/// `ROUTE_CHECK_INTERVAL_SECONDS`: the reconnect probe interval.
pub(super) const ROUTE_CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);
/// `MAX_ROUTE_CHANGES`.
pub(super) const MAX_ROUTE_CHANGES: usize = 2;

/// Only versioned snapshots can be replayed on a replacement socket.
/// A legacy call is bound to its original transport for its entire lifetime.
pub(super) fn begin_sync_call(
    rpc: &crate::socketio_rpc::SocketIoRpc,
    socket_id: &str,
    versioned: bool,
) -> Result<crate::socketio_rpc::SocketIoCall, crate::socketio_rpc::RpcError> {
    if versioned {
        rpc.begin_ignoring_peer_close(socket_id, SYNC_NAMESPACE)
    } else {
        rpc.begin(socket_id, SYNC_NAMESPACE)
    }
}

/// `_call_on_routes`: await the acknowledgement while re-reading the device's
/// online document once per second. A reconnected socket re-resolves the owned
/// route and re-publishes the same payload to the new socket; a non-plugin
/// payload, a changed Runtime instance, or an exhausted retry budget aborts the
/// dispatch (the source's `ConnectionError`, whose `str()` is the recorded
/// error text).
pub(super) async fn await_acknowledgement(
    state: &PluginState,
    user_id: i64,
    route: &OnlineRoute,
    call: crate::socketio_rpc::SocketIoCall,
    deadline: std::time::Duration,
    dispatch: &Value,
    versioned: bool,
) -> Result<Value, crate::socketio_rpc::RpcError> {
    use crate::socketio_rpc::RpcError;
    let started = std::time::Instant::now();
    let mut socket_id = route.socket_id.clone();
    let mut call = Some(call);
    for attempt in 0..=MAX_ROUTE_CHANGES {
        let remaining = deadline.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Err(RpcError::Timeout);
        }
        let Some(pending) = call.take() else {
            return Err(RpcError::Closed);
        };
        let next = tokio::select! {
            biased;
            acknowledged = pending.wait(remaining) => return acknowledged,
            next = poll_until_route_change(state, user_id, route, &socket_id) => next.ok_or(RpcError::Closed)?,
        };
        if !versioned || attempt == MAX_ROUTE_CHANGES {
            return Err(RpcError::Closed);
        }
        if !supports_plugin_sync_v2(next.online.get("runtime_features")) {
            return Err(RpcError::Closed);
        }
        let Some(rpc) = state.socketio_rpc.as_ref() else {
            return Err(RpcError::Unavailable(
                "Socket.IO Redis adapter is unavailable".into(),
            ));
        };
        // The retry dispatch is still an adapter publish: keep it on the
        // adapter's connection, not the shared plugin-write session.
        let Some(redis) = state.socketio_redis.as_ref() else {
            return Err(RpcError::Unavailable(
                "Socket.IO Redis adapter is unavailable".into(),
            ));
        };
        socket_id = next.socket_id.clone();
        // The retry is the same source `sio.call`: a peer-close advisory does
        // not cancel it, only its acknowledgement or the dispatch deadline.
        let next_call = rpc
            .begin_ignoring_peer_close(&socket_id, SYNC_NAMESPACE)
            .map_err(|_| RpcError::Unavailable("callback registration failed".into()))?;
        let data =
            serde_json::to_string(&Value::Array(vec![dispatch.clone()])).expect("serializes");
        let message = crate::socketio_emit::emit_message_with_callback(
            SYNC_EVENT,
            &data,
            SYNC_NAMESPACE,
            &socket_id,
            Some((&socket_id, next_call.id())),
        );
        tracing::info!(source = source(), retry = true, "plugin_sync_rpc_publish");
        if redis
            .publish(crate::socketio_emit::SOCKETIO_CHANNEL, message)
            .await
            .is_err()
        {
            return Err(RpcError::Unavailable(
                "Socket.IO Redis adapter is unavailable".into(),
            ));
        }
        call = Some(next_call);
    }
    Err(RpcError::Closed)
}

/// `_changed_route`: the source's probe loop, not a single probe.
///
/// The source's `_changed_route` is a `while True` that sleeps one interval and
/// re-reads the device's online document on every iteration, returning only
/// once a read reports a socket that differs from the dispatched one. A short
/// acknowledgement therefore observes one probe, a two-second one observes two,
/// and the loop is bounded only by the dispatch deadline — exactly as
/// `asyncio.wait_for` bounds the source's `while True`.
///
/// Each iteration issues one `GET device:online:<user>:<device>`
/// (`backend/app/services/device/capability_sync_rpc.py:23-30`).
async fn poll_until_route_change(
    state: &PluginState,
    user_id: i64,
    route: &OnlineRoute,
    socket_id: &str,
) -> Option<OnlineRoute> {
    loop {
        tokio::time::sleep(ROUTE_CHECK_INTERVAL).await;
        if !route_changed(
            read_online_document(state, user_id, route).await.as_ref(),
            socket_id,
        ) {
            continue;
        }
        // Resolve the original logical identity even if its submitted alias has
        // changed. Keep the outstanding ACK live during both route reads.
        let OnlineRouteResolution::Ready(next) =
            crate::plugins_installed::online_route::resolve_persisted_route(
                state,
                user_id,
                route.binding.canonical_id(),
            )
            .await
            .ok()?
        else {
            return None;
        };
        if can_retry_on_route(route, socket_id, &next) {
            return Some(next);
        }
        if !same_runtime(route, &next) {
            return None;
        }
    }
}

/// `_changed_route`'s probe: one read of the dispatched route's online document.
async fn read_online_document(
    state: &PluginState,
    user_id: i64,
    route: &OnlineRoute,
) -> Option<Value> {
    let key = format!("device:online:{user_id}:{}", route.runtime_device_id);
    crate::devices::cache_manager_get(state.redis.as_ref(), &key).await
}

/// `_changed_route`'s comparison: only a non-empty socket that differs from the
/// dispatched one reports a reconnect; every other read keeps polling.
pub(super) fn route_changed(online: Option<&Value>, socket_id: &str) -> bool {
    let reported = online
        .and_then(|document| document.get("socket_id"))
        .and_then(Value::as_str)
        .map(str::trim);
    matches!(reported, Some(reported) if !reported.is_empty() && reported != socket_id)
}

fn same_runtime(initial: &OnlineRoute, next: &OnlineRoute) -> bool {
    next.binding == initial.binding
        && next.runtime_device_id == initial.runtime_device_id
        && next.runtime_instance_id == initial.runtime_instance_id
}

fn can_retry_on_route(initial: &OnlineRoute, socket_id: &str, next: &OnlineRoute) -> bool {
    same_runtime(initial, next) && next.socket_id != socket_id
}

/// A dispatch failure that keeps the desired snapshot for result recording.
pub(super) fn snapshot_failure(
    device_id: &str,
    snapshot: &Option<Value>,
    error: &str,
) -> SyncResult {
    let mut result = SyncResult::failure(device_id, None, error);
    result.desired_plugin_snapshot = snapshot.clone();
    result
}

/// `sio.call`'s return value: the single positional ack argument.
pub(crate) fn ack_argument(args: &Value) -> &Value {
    match args {
        Value::Array(items) if items.len() == 1 => &items[0],
        other => other,
    }
}

/// `ACKNOWLEDGEMENT_TIMEOUT_TEXT`: the message of the `TimeoutError`
/// `call_capability_sync` raises when the total deadline expires
/// (`backend/app/services/device/capability_sync_rpc.py:119-124`).
pub(super) const ACKNOWLEDGEMENT_TIMEOUT_TEXT: &str =
    "Device capability sync acknowledgement timed out";

/// Python `str(exc)` for the mapped dispatch failure.
///
/// Source `sync_device_payload` catches the dispatch exception and stores
/// `str(exc)` as `result.error`, so an expired deadline reports the raised
/// `TimeoutError` message rather than an empty reason
/// (`backend/app/services/device/capability_sync_service.py:576-586`).
pub(super) fn error_text(error: &crate::socketio_rpc::RpcError) -> &'static str {
    match error {
        crate::socketio_rpc::RpcError::Timeout => ACKNOWLEDGEMENT_TIMEOUT_TEXT,
        crate::socketio_rpc::RpcError::Closed => "connection closed",
        crate::socketio_rpc::RpcError::Unavailable(_) => "Socket.IO Redis adapter is unavailable",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn disconnect_ends_only_non_replayable_sync_without_waiting_for_timeout() {
        use crate::socketio_rpc::{RpcError, SocketIoRpc};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rpc = SocketIoRpc::start(&crate::config::RedisConfig {
            host: "127.0.0.1".into(),
            port: listener.local_addr().unwrap().port(),
            db: 0,
            password: None,
            slave: None,
        });
        let legacy = begin_sync_call(&rpc, "sid", false).unwrap();
        let versioned = begin_sync_call(&rpc, "sid", true).unwrap();
        let started = Instant::now();
        rpc.disconnect("sid", SYNC_NAMESPACE, SYNC_TIMEOUT_SECONDS);
        assert!(matches!(
            legacy.wait(SYNC_TIMEOUT_SECONDS).await,
            Err(RpcError::Closed)
        ));
        assert_eq!(started.elapsed(), std::time::Duration::ZERO);
        assert!(matches!(
            begin_sync_call(&rpc, "sid", false),
            Err(RpcError::Closed)
        ));
        let ack = serde_json::json!([{"success": true}]);
        assert!(rpc.deliver_local("sid", SYNC_NAMESPACE, versioned.id(), &ack));
        assert_eq!(versioned.wait(SYNC_TIMEOUT_SECONDS).await.unwrap(), ack);
    }

    #[tokio::test(start_paused = true)]
    async fn an_ack_can_cancel_the_route_probe() {
        let ack_delay = std::time::Duration::from_millis(950);
        let started = tokio::time::Instant::now();
        tokio::select! {
            () = tokio::time::sleep(ROUTE_CHECK_INTERVAL) => panic!("route probe finished before the ACK"),
            () = tokio::time::sleep(ack_delay) => {}
        }
        assert_eq!(started.elapsed(), ack_delay);
    }

    #[test]
    fn reconnect_must_keep_the_initial_runtime_and_change_the_current_socket() {
        let route = |device: &str, instance: Option<&str>, socket: &str| {
            OnlineRoute {
            binding:crate::device_identity::DeviceBinding::from_owned_record(7,&crate::device_identity::DeviceKindRow{
                id:7,name:device.to_owned(),json:serde_json::json!({"spec":{"deviceId":device,"runtimeInstanceId":instance}}),
            }).unwrap(),
            runtime_device_id: device.to_owned(),
            runtime_instance_id: instance.map(str::to_owned),
            socket_id: socket.to_owned(),
            online: Value::Null,
        }
        };
        let initial = route("device", Some("runtime"), "first");
        assert!(can_retry_on_route(
            &initial,
            "second",
            &route("device", Some("runtime"), "third")
        ));
        for next in [
            route("device", Some("runtime"), "second"),
            route("other-device", Some("runtime"), "third"),
            route("device", Some("replacement"), "third"),
            route("device", None, "third"),
        ] {
            assert!(!can_retry_on_route(&initial, "second", &next));
        }
    }
}
