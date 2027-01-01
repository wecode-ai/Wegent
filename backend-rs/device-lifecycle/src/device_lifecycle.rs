// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/local-executor` registration and disconnect behavior.
//!
//! Source: `app/api/ws/device_namespace.py::on_device_register` /
//! `_register_device_session` and `on_disconnect`, over
//! `app/services/device_service.py` and
//! `app/services/device/local_provider.py`.
//!
//! Ported here: payload validation, the `workspace_runner` scope rejection,
//! cloud-device matching, the registration upsert plus its reconnect debounce,
//! session/room identity, the Redis online document, the `device:online`
//! broadcast, and the post-ACK capability-sync and execution-reconcile
//! hand-offs.
//!
//! The disconnect uses the strict `get_or_raise` online read, so a read or
//! document-type failure stops the cleanup before any explicit offline delete.

use std::time::Duration;

use brz_redis::RedisService;
use brz_socket_io::{ClientError, Reply};
use serde::Serialize;
use serde_json::{Value, json};

use wegent_devices::device_identity_lock::{IDENTITY_LOCK_BODY_TIMEOUT, IdentityLock};
use wegent_devices::{device_online_state, device_presence};
use wegent_python_compat::json_compat;
use wegent_socket_events::socketio_emit;

use crate::device::{self, DeviceType, RegisterPayload};
use crate::session::{DeviceSession, RegistrationSession};
use crate::{DeviceEvent, LifecycleEffects, LifecycleServices};

/// `DEVICE_DISCONNECT_FAILURE_GRACE_SECONDS`.
const DISCONNECT_GRACE: Duration = Duration::from_secs(2);

/// The source's raw registration ACK (`_register_device_session`'s return).
///
/// Source `device_namespace.py:1840-1844` returns the reported `device_id` and
/// the canonical record-scoped `device_route_id` (`route_id`) alongside
/// `success`; recording `20261105033227` ACKs all ten successful registrations
/// with that third field.
#[derive(Serialize)]
struct RegisterAck<'a> {
    server_time_ms: i64,
    success: bool,
    device_id: &'a str,
    device_route_id: &'a str,
    device_type: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_record_id: Option<i64>,
}

/// The source's business rejection ACK (`{"error": str}`).
#[derive(Serialize)]
struct ErrorAck<'a> {
    error: &'a str,
}

fn error_ack(message: &str) -> Value {
    serde_json::to_value(ErrorAck { error: message }).expect("a string serializes")
}

/// `on_device_register` -> `_register_device_session`.
pub async fn register(
    state: &LifecycleServices<'_>,
    effects: &dyn LifecycleEffects,
    session: &DeviceSession,
    socket_id: &str,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let Some(_online_write) = session.online_write().await else {
        return Ok(Reply::payload(error_ack("Device connection is closed")));
    };
    let payload = match RegisterPayload::parse(&data) {
        Ok(payload) => payload,
        Err(error) => {
            return Ok(Reply::payload(error_ack(&format!(
                "Invalid payload: {error}"
            ))));
        }
    };
    let snapshot = session.snapshot();
    if snapshot.auth_type == "workspace_runner"
        && (payload.device_id != snapshot.user_name || payload.device_type != DeviceType::Local)
    {
        return Ok(Reply::payload(error_ack(
            "Runner credential is scoped to its registered device",
        )));
    }
    let Some(redis) = state.redis else {
        tracing::error!("device identity lock unavailable: no Redis service");
        return Ok(identity_lock_unavailable());
    };
    let registration = with_identity_lock(redis, snapshot.user_id, || {
        register_session(state, effects, session, socket_id, payload)
    })
    .await?;
    let Some((reply, rooms)) = registration else {
        return Ok(identity_lock_unavailable());
    };
    // A failed lock release must not subscribe the device. Recheck the
    // connection after the final await, before publishing the ACK.
    if let Some(rooms) = rooms {
        effects.join_device_rooms(socket_id, rooms)?;
    }
    Ok(reply)
}

/// The source's unavailable ACK when the lock cannot be taken or released.
pub(super) fn identity_lock_unavailable() -> Reply<Value> {
    Reply::payload(error_ack(
        "Device identity operation is temporarily unavailable; reconnect to retry",
    ))
}

/// Hold the shared identity lock across registration and online publication.
///
/// The body's error ACK is still produced under the lock, and the release
/// happens before the ACK is returned. Acquisition
/// exhaustion, a Redis failure, the 20 s body timeout and a failed release all
/// take the source's "temporarily unavailable" branch.
async fn with_identity_lock<R, F, Fut, T>(
    redis: &R,
    user_id: i64,
    body: F,
) -> Result<Option<T>, ClientError>
where
    R: brz_redis::Redis,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T, ClientError>>,
{
    match with_device_identity_lock(redis, user_id, body).await {
        Ok(reply) => reply.map(Some),
        Err(()) => Ok(None),
    }
}

pub(super) async fn with_device_identity_lock<R, F, Fut, T>(
    redis: &R,
    user_id: i64,
    body: F,
) -> Result<T, ()>
where
    R: brz_redis::Redis,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = T>,
{
    let lock = match IdentityLock::acquire(redis, user_id).await {
        Ok(Some(lock)) => lock,
        // `Lock.__aenter__` raises `LockError` (a `RedisError`) when the
        // blocking budget expires; `acquire` propagates a request failure.
        Ok(None) => {
            tracing::warn!(user_id, "device identity lock is held by another worker");
            return Err(());
        }
        Err(error) => {
            tracing::error!(%error, user_id, "device identity lock acquisition failed");
            return Err(());
        }
    };
    // `async with asyncio.timeout(20):` wraps only the session handler body.
    let outcome = tokio::time::timeout(IDENTITY_LOCK_BODY_TIMEOUT, body()).await;
    // `Lock.__aexit__` releases before the body's outcome escapes; a release
    // failure is a `RedisError` and takes the source's unavailable branch.
    if let Err(error) = lock.release().await {
        tracing::warn!(%error, user_id, "device identity lock release failed");
        return Err(());
    }
    match outcome {
        Ok(result) => Ok(result),
        Err(_) => {
            tracing::warn!(user_id, "device identity operation timed out");
            Err(())
        }
    }
}

/// `_register_device_session`: the registration body (no identity lock).
async fn register_session(
    state: &LifecycleServices<'_>,
    effects: &dyn LifecycleEffects,
    session: &DeviceSession,
    socket_id: &str,
    mut payload: RegisterPayload,
) -> Result<(Reply<Value>, Option<[String; 2]>), ClientError> {
    let snapshot = session.snapshot();
    let user_id = snapshot.user_id;
    let client_ip = snapshot.client_ip.clone();
    let runtime_transfer_host = device::normalize_runtime_transfer_host(
        payload
            .runtime_transfer_host
            .as_deref()
            .or(payload.client_ip.as_deref()),
    );
    let runtime_transfer_port = payload.effective_transfer_port();

    let mut is_cloud_device = false;
    let mut device_record_id = None;
    let mut route_id = payload.device_id.clone();
    let mut logical_device_id = None;
    let mut persisted_display_name = None;
    // Resolve server provisioning and restore soft-deleted managed rows before
    // a local reconnect can reuse its cache.
    match device::match_cloud_device(
        state.mysql,
        state.redis,
        user_id,
        &payload,
        runtime_transfer_host.as_deref(),
        snapshot.auth_type != "workspace_runner",
    )
    .await
    {
        Ok(Some(row)) => {
            device_record_id = Some(row.id);
            is_cloud_device = true;
            if payload.device_type != DeviceType::Cloud {
                tracing::warn!(
                    user_id,
                    device_id = %payload.device_id,
                    reported_type = payload.device_type.value(),
                    "preserving managed cloud type for its pinned Runtime"
                );
                payload.device_type = DeviceType::Cloud;
            }
            // Cloud registrations route by the executor's validated id.
            // Keep the Kind name for reads and writes to the owned record.
            let registered = device::registered(&row, &payload, true);
            route_id = registered.route_id;
            logical_device_id = Some(row.name);
            persisted_display_name = Some(registered.display_name);
        }
        Ok(None) => {}
        Err(mismatch) => {
            return Ok((
                Reply::payload(error_ack(&format!("Registration failed: {mismatch}"))),
                None,
            ));
        }
    }

    if !is_cloud_device {
        let fingerprint = registration_fingerprint(
            &payload,
            client_ip.as_deref(),
            runtime_transfer_host.as_deref(),
            runtime_transfer_port,
        );
        persisted_display_name =
            effects.recent_display_name(user_id, &payload.device_id, &fingerprint);
        let requires_identity_check = matches!(
            payload.device_type,
            DeviceType::App | DeviceType::Cloud | DeviceType::Remote
        );
        if persisted_display_name.is_none()
            || requires_identity_check
            || device::get_online(state.redis, user_id, &payload.device_id)
                .await
                .is_none()
        {
            match device::upsert_device(
                state.mysql,
                state.redis,
                user_id,
                &payload,
                runtime_transfer_host.as_deref(),
                client_ip.as_deref(),
            )
            .await
            {
                Ok(row) => {
                    device_record_id = Some(row.id);
                    // `upsert_device_crd` refreshes the committed row; the
                    // caller reads the fresh `displayName` (or name) and
                    // derives the route from it.
                    let registered = device::registered(&row, &payload, false);
                    route_id = registered.route_id.clone();
                    // `spec.displayName or payload.name`, without rewriting a
                    // non-empty stored value.
                    let display_name = row
                        .json
                        .get("spec")
                        .and_then(|spec| spec.get("displayName"))
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| payload.name.clone());
                    persisted_display_name = Some(display_name.clone());
                    effects.remember_registration(
                        user_id,
                        &payload.device_id,
                        fingerprint,
                        display_name,
                    );
                }
                Err(error) => {
                    return Ok((
                        Reply::payload(error_ack(&format!("Registration failed: {error}"))),
                        None,
                    ));
                }
            }
        }
    }

    let effective_device_name = persisted_display_name.unwrap_or_else(|| payload.name.clone());
    let execution_target_id = device::execution_target_id(&route_id, &payload);
    let logical_device_id = logical_device_id.unwrap_or_else(|| route_id.clone());
    session.apply_registration(RegistrationSession {
        reported_device_id: payload.device_id.clone(),
        route_id: route_id.clone(),
        logical_device_id,
        device_name: effective_device_name.clone(),
        runtime_transfer_host: runtime_transfer_host.clone(),
        runtime_transfer_port,
        runtime_instance_id: payload.runtime_instance_id.clone(),
        device_type: payload.device_type,
        execution_target_id: execution_target_id.clone(),
    });

    let last_heartbeat = device::local_isoformat();
    let online = device::online_payload(
        socket_id,
        &effective_device_name,
        snapshot.client_ip.as_deref(),
        &payload,
        &device::RuntimeTransfer {
            personal_key_id: snapshot.device.personal_key_id,
            host: runtime_transfer_host.as_deref(),
            port: runtime_transfer_port,
            instance_id: payload.runtime_instance_id.as_deref(),
            features: payload.runtime_features.as_ref(),
        },
        &last_heartbeat,
    );
    // The source ignores this write's result; a stale online document is
    // repaired by the next heartbeat.
    device::set_online(state.redis, user_id, &route_id, &online).await;

    broadcast_online(
        effects,
        state.redis,
        user_id,
        &route_id,
        &effective_device_name,
    )
    .await;
    let ack = serde_json::to_value(RegisterAck {
        server_time_ms: chrono::Utc::now().timestamp_millis(),
        success: true,
        device_id: &payload.device_id,
        // `_register_device_session` returns the canonical record-scoped route
        // so the Runtime can address this exact installation even when
        // historical records share its name.
        device_route_id: &route_id,
        device_type: payload.device_type.value(),
        device_record_id,
    })
    .expect("a registration acknowledgement serializes");
    // Source `_schedule_background_task` runs the capability sync and then the
    // execution reconciliation before the handler returns its ACK
    // (`device_namespace.py:1815-1826`); `asyncio.create_task` does not depend
    // on ACK delivery. Scheduling them here, on the handler's guaranteed path,
    // reproduces that. Hanging them on `after_reply` instead would silently
    // drop them when the reply is applied after the socket closed, because
    // `complete_event` only runs those continuations for a completed reply
    // (`brz-socket-io business.rs:352-385`).
    effects.registered(user_id, &route_id);
    let rooms = [
        format!("device:{user_id}:{route_id}"),
        format!("execution-target:{user_id}:{execution_target_id}"),
    ];
    Ok((Reply::payload(ack), Some(rooms)))
}

/// `DeviceRegistrationFingerprint` for the reconnect debounce.
fn registration_fingerprint(
    payload: &RegisterPayload,
    client_ip: Option<&str>,
    runtime_transfer_host: Option<&str>,
    runtime_transfer_port: Option<i64>,
) -> super::session::RegistrationFingerprint {
    super::session::RegistrationFingerprint {
        display_name: payload.name.trim().to_owned(),
        client_ip: client_ip.unwrap_or_default().trim().to_owned(),
        device_type: payload.device_type.value(),
        bind_shell: payload.bind_shell.value(),
        runtime_transfer_host: runtime_transfer_host.unwrap_or_default().trim().to_owned(),
        runtime_transfer_port,
        runtime_instance_id: payload
            .runtime_instance_id
            .as_deref()
            .unwrap_or_default()
            .trim()
            .to_owned(),
        app_device_id: payload
            .app_device_id
            .as_deref()
            .unwrap_or_default()
            .trim()
            .to_owned(),
    }
}

/// `_broadcast_device_online`: local delivery plus the adapter publish for
/// every other worker subscribed to the user's chat rooms.
pub async fn broadcast_online(
    effects: &dyn LifecycleEffects,
    redis: Option<&RedisService>,
    user_id: i64,
    device_id: &str,
    name: &str,
) {
    let payload = json!({
        "device_id": device_id,
        "name": name,
        "status": "online",
    });
    if let Err(error) = effects
        .emit_local(DeviceEvent::Online, user_id, &payload)
        .await
    {
        tracing::warn!(%error, user_id, "device:online local delivery failed");
    }
    publish_chat_event(redis, "device:online", &payload, user_id).await;
}

/// `_broadcast_device_offline`.
async fn broadcast_offline(
    effects: &dyn LifecycleEffects,
    redis: Option<&RedisService>,
    user_id: i64,
    device_id: &str,
) {
    let payload = json!({ "device_id": device_id });
    if let Err(error) = effects
        .emit_local(DeviceEvent::Offline, user_id, &payload)
        .await
    {
        tracing::warn!(%error, user_id, "device:offline local delivery failed");
    }
    publish_chat_event(redis, "device:offline", &payload, user_id).await;
}

/// `emit_chat_user_event`'s Redis-adapter half (`AsyncPubSubManager.emit` after
/// the local `_handle_emit`).
///
/// The local emit sends the payload as the event's single argument, while the
/// adapter message carries python-socketio's positional argument list
/// (`[payload]`).
pub async fn publish_chat_event(
    redis: Option<&RedisService>,
    event: &str,
    payload: &Value,
    user_id: i64,
) {
    for room in [format!("user:{user_id}"), format!("wework:user:{user_id}")] {
        publish_room_event(redis, event, payload, "/chat", &room).await;
    }
}

/// `AsyncPubSubManager.emit`'s Redis half for one namespace room or socket id.
pub async fn publish_room_event(
    redis: Option<&RedisService>,
    event: &str,
    payload: &Value,
    namespace: &str,
    room: &str,
) {
    let Some(redis) = redis else {
        return;
    };
    use brz_redis::Redis as _;
    let data = json_compat::python_json_value(&Value::Array(vec![payload.clone()]));
    let message = socketio_emit::emit_message(event, &data, namespace, room);
    if let Err(error) = redis
        .publish(socketio_emit::SOCKETIO_CHANNEL, message)
        .await
    {
        tracing::error!(%error, event, namespace, room, "Socket.IO adapter publish failed");
    }
}

/// `on_disconnect`'s online-state gate.
///
/// The source reads `get_device_online_info` (a strict
/// `cache_manager.get_or_raise`) twice around
/// `DEVICE_DISCONNECT_FAILURE_GRACE_SECONDS`. `get_or_raise` raises on a
/// transport or decode failure, and a truthy non-dict document raises on its
/// `.get(...)`; `on_disconnect` catches both at its outer boundary, so they
/// skip the rest of the cleanup: no grace sleep and no explicit offline
/// delete. A missing or falsy document is a normal cache miss and keeps the
/// original flow.
async fn online_cleanup_permitted<R: brz_redis::Redis + ?Sized>(
    redis: &R,
    user_id: i64,
    device_id: &str,
    socket_id: &str,
    grace: Duration,
) -> bool {
    match device_online_state::read_online_state_with(redis, user_id, device_id).await {
        Ok(online) => match stale_online_state(online, socket_id) {
            Ok(true) => return false,
            Ok(false) => {}
            Err(()) => {
                tracing::error!(
                    user_id,
                    device_id,
                    "device online state is not a dict; disconnect cleanup skipped"
                );
                return false;
            }
        },
        Err(_) => {
            tracing::error!(
                user_id,
                device_id,
                "device online state read failed; disconnect cleanup skipped"
            );
            return false;
        }
    }
    tokio::time::sleep(grace).await;
    match device_online_state::read_online_state_with(redis, user_id, device_id).await {
        Ok(online) => match stale_online_state(online, socket_id) {
            Ok(stale) => !stale,
            Err(()) => {
                tracing::error!(
                    user_id,
                    device_id,
                    "device online state re-read is not a dict; disconnect cleanup skipped"
                );
                false
            }
        },
        Err(_) => {
            tracing::error!(
                user_id,
                device_id,
                "device online state re-read failed; disconnect cleanup skipped"
            );
            false
        }
    }
}

/// `online_socket_id = online_info.get("socket_id") if online_info else None`
/// followed by `if online_socket_id and online_socket_id != sid: return`.
///
/// `Err(())` is the source's `AttributeError` for a truthy non-dict document.
/// A falsy document, a missing/falsy `socket_id`, or a stored string equal to
/// the disconnecting session is not stale; any truthy value that is not the
/// same string (including a non-string) is.
fn stale_online_state(online: Option<Value>, socket_id: &str) -> Result<bool, ()> {
    let Some(online) = online else {
        return Ok(false);
    };
    if !json_compat::python_truthy(&online) {
        return Ok(false);
    }
    let Value::Object(document) = online else {
        return Err(());
    };
    let Some(online_socket_id) = document.get("socket_id") else {
        return Ok(false);
    };
    if !json_compat::python_truthy(online_socket_id) {
        return Ok(false);
    }
    Ok(match online_socket_id {
        Value::String(value) => value != socket_id,
        // A truthy non-string never equals the socket-id string.
        _ => true,
    })
}

/// `on_disconnect`.
pub async fn disconnect<F, Fut>(
    state: &LifecycleServices<'_>,
    effects: &dyn LifecycleEffects,
    session: &DeviceSession,
    socket_id: &str,
    fail_disconnected_tasks: F,
) where
    F: FnOnce(i64, String) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    // The transport is gone even if its stable route already points to a new SID.
    let close = session.close_online_writes();
    publish_peer_closed(state, socket_id).await;
    let _closed = close.await;
    // Start retention after the last permitted heartbeat or registration write.
    publish_peer_closed(state, socket_id).await;
    if let Some((user_id, device_id)) = disconnect_projection(state, session, socket_id).await {
        // Task failures and their committed chat:error delivery precede the
        // offline broadcast. Keep the online-write fence for both effects.
        fail_disconnected_tasks(user_id, device_id.clone()).await;
        broadcast_offline(effects, state.redis, user_id, &device_id).await;
    }
}

async fn publish_peer_closed(state: &LifecycleServices<'_>, socket_id: &str) {
    use brz_redis::Redis as _;
    if let Some(rpc) = state.socketio_rpc {
        rpc.disconnect(
            socket_id,
            "/local-executor",
            Duration::from_secs(device::ONLINE_TTL_SECONDS),
        );
    }
    if let Some(redis) = state.redis {
        let message = serde_json::json!({"method":"runtime_peer_closed","sid":socket_id,"namespace":"/local-executor","retain_ms":device::ONLINE_TTL_SECONDS * 1000,"host_id":socketio_emit::host_id()});
        if redis
            .publish(socketio_emit::SOCKETIO_CHANNEL, message.to_string())
            .await
            .is_err()
        {
            tracing::warn!(
                code = "runtime_peer_close_publish_failed",
                "Device RPC disconnect notification deferred"
            );
        }
    }
}

async fn disconnect_projection(
    state: &LifecycleServices<'_>,
    session: &DeviceSession,
    socket_id: &str,
) -> Option<(i64, String)> {
    let snapshot = session.snapshot();
    let user_id = snapshot.user_id;
    let device_id = snapshot.device.device_id.clone()?;

    let Some(redis) = state.redis else {
        // The source's `get_or_raise` raises without a cache client, so the
        // disconnect cleanup never reaches the delete.
        tracing::error!(
            user_id,
            device_id,
            "device online state unavailable: disconnect cleanup skipped"
        );
        return None;
    };
    if !online_cleanup_permitted(redis, user_id, &device_id, socket_id, DISCONNECT_GRACE).await {
        return None;
    }
    if let Some(online) = device::get_online(state.redis, user_id, &device_id).await
        && online["socket_id"] == socket_id
        && let Some(observed) = online["last_heartbeat"]
            .as_str()
            .and_then(device_presence::parse_observed_time)
    {
        super::device_upsert::persist_observation(
            state.mysql,
            user_id,
            snapshot
                .device
                .logical_device_id
                .as_deref()
                .unwrap_or(&device_id),
            snapshot.device.runtime_instance_id.as_deref(),
            observed,
            true,
        )
        .await;
    }
    if !device::clear_online(state.redis, user_id, &device_id).await {
        // `delete_or_raise` surfaces the failure to `on_disconnect`'s outer
        // handler, which skips the rest of the cleanup.
        return None;
    }
    Some((user_id, device_id))
}

#[cfg(test)]
#[path = "device_lifecycle_tests.rs"]
mod tests;
