# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest

from app.api.ws import device_namespace
from app.api.ws.device_namespace import DeviceNamespace
from app.schemas.device import DeviceType


@pytest.fixture(autouse=True)
def isolate_execution_reconciliation(monkeypatch):
    """Keep unrelated task recovery and its first import outside timing assertions."""
    from app.tasks import robot_queue_tasks

    monkeypatch.setattr(robot_queue_tasks, "reconcile_device_executions", AsyncMock())

    @asynccontextmanager
    async def identity_lock(user_id):
        yield

    monkeypatch.setattr(device_namespace, "device_identity_lock", identity_lock)


@pytest.mark.asyncio
async def test_device_register_does_not_wait_for_capability_sync(monkeypatch):
    namespace = DeviceNamespace()
    sync_started = asyncio.Event()
    sync_release = asyncio.Event()

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "client_ip": "127.0.0.1",
        }

    async def fake_run_sync_in_executor(func, *args):
        return True, "MacBook", None, "device-1"

    async def slow_capability_sync(*, user_id, device_id, device_type):
        assert device_type == DeviceType.LOCAL
        sync_started.set()
        await sync_release.wait()

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    save_session = AsyncMock()
    enter_room = AsyncMock()
    monkeypatch.setattr(namespace, "save_session", save_session)
    monkeypatch.setattr(namespace, "enter_room", enter_room)
    monkeypatch.setattr(namespace, "_match_cloud_device", AsyncMock(return_value=None))
    monkeypatch.setattr(namespace, "_broadcast_device_online", AsyncMock())
    monkeypatch.setattr(
        namespace,
        "_sync_global_capabilities_to_registered_device",
        slow_capability_sync,
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        fake_run_sync_in_executor,
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "set_device_online",
        AsyncMock(return_value=True),
    )

    register_task = asyncio.create_task(
        namespace.on_device_register(
            "sid-1",
            {
                "device_id": "device-1",
                "name": "MacBook",
                "executor_version": "1.8.0",
            },
        )
    )

    await asyncio.wait_for(sync_started.wait(), timeout=0.5)
    result = await asyncio.wait_for(register_task, timeout=0.5)

    assert result == {
        "success": True,
        "device_id": "device-1",
        "device_route_id": "device-1",
        "device_type": "local",
    }
    sync_release.set()


@pytest.mark.asyncio
async def test_device_register_debounces_repeated_db_upserts(monkeypatch):
    namespace = DeviceNamespace()
    upsert_calls = []

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "client_ip": "127.0.0.1",
        }

    async def fake_run_sync_in_executor(func, *args):
        upsert_calls.append((func, args))
        return True, "MacBook", None, "device-1"

    save_session = AsyncMock()
    enter_room = AsyncMock()
    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(namespace, "save_session", save_session)
    monkeypatch.setattr(namespace, "enter_room", enter_room)
    monkeypatch.setattr(namespace, "_match_cloud_device", AsyncMock(return_value=None))
    monkeypatch.setattr(namespace, "_broadcast_device_online", AsyncMock())
    monkeypatch.setattr(
        namespace,
        "_sync_global_capabilities_to_registered_device",
        AsyncMock(),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        fake_run_sync_in_executor,
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "set_device_online",
        AsyncMock(return_value=True),
    )

    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(side_effect=[{"socket_id": "sid-1"}, None]),
    )
    payload = {
        "device_id": "device-1",
        "name": "MacBook",
        "executor_version": "1.8.0",
    }

    first = await namespace.on_device_register("sid-1", payload)
    second = await namespace.on_device_register("sid-2", payload)

    assert first == {
        "success": True,
        "device_id": "device-1",
        "device_route_id": "device-1",
        "device_type": "local",
    }
    assert second == {
        "success": True,
        "device_id": "device-1",
        "device_route_id": "device-1",
        "device_type": "local",
    }
    assert len(upsert_calls) == 1

    # A missing online key may mean this registration was removed.
    assert (await namespace.on_device_register("sid-3", payload))["success"]
    assert len(upsert_calls) == 2


@pytest.mark.asyncio
async def test_device_register_does_not_mark_online_when_session_disappears(
    monkeypatch,
):
    namespace = DeviceNamespace()

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "client_ip": "127.0.0.1",
        }

    async def fake_run_sync_in_executor(func, *args):
        return True, "MacBook", None, "device-1"

    set_device_online = AsyncMock(return_value=True)

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(
        namespace,
        "save_session",
        AsyncMock(side_effect=KeyError("Session not found")),
    )
    monkeypatch.setattr(namespace, "enter_room", AsyncMock())
    monkeypatch.setattr(namespace, "_match_cloud_device", AsyncMock(return_value=None))
    monkeypatch.setattr(namespace, "_broadcast_device_online", AsyncMock())
    monkeypatch.setattr(
        namespace,
        "_sync_global_capabilities_to_registered_device",
        AsyncMock(),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        fake_run_sync_in_executor,
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "set_device_online",
        set_device_online,
    )

    result = await namespace.on_device_register(
        "sid-1",
        {
            "device_id": "device-1",
            "name": "MacBook",
            "executor_version": "1.8.0",
        },
    )
    assert result == {"error": "Client disconnected during device registration"}
    set_device_online.assert_not_awaited()
    namespace.enter_room.assert_not_awaited()
    namespace._broadcast_device_online.assert_not_awaited()


@pytest.mark.asyncio
async def test_local_device_register_does_not_match_cloud_device_by_ip(monkeypatch):
    namespace = DeviceNamespace()
    upsert_calls = []
    match_cloud_device = AsyncMock(return_value="standalone-admin-device")

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "client_ip": "198.18.0.1",
        }

    async def fake_run_sync_in_executor(func, *args):
        upsert_calls.append((func, args))
        return True, "MacBook", None, "device-1"

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(namespace, "save_session", AsyncMock())
    monkeypatch.setattr(namespace, "enter_room", AsyncMock())
    monkeypatch.setattr(namespace, "_match_cloud_device", match_cloud_device)
    monkeypatch.setattr(namespace, "_broadcast_device_online", AsyncMock())
    monkeypatch.setattr(
        namespace,
        "_sync_global_capabilities_to_registered_device",
        AsyncMock(),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        fake_run_sync_in_executor,
    )
    set_device_online = AsyncMock(return_value=True)
    monkeypatch.setattr(
        device_namespace.device_service, "set_device_online", set_device_online
    )

    result = await namespace.on_device_register(
        "sid-local",
        {
            "device_id": "hw-local",
            "name": "MacBook",
            "device_type": DeviceType.LOCAL.value,
            "executor_version": "1.8.5",
            "client_ip": "198.18.0.1",
        },
    )

    # The fake registration layer returns the route id "device-1".
    assert result == {
        "success": True,
        "device_id": "hw-local",
        "device_route_id": "device-1",
        "device_type": "local",
    }
    match_cloud_device.assert_not_awaited()
    assert len(upsert_calls) == 1
    assert upsert_calls[0][1][4] == DeviceType.LOCAL.value
    set_device_online.assert_awaited_once()


@pytest.mark.asyncio
async def test_device_register_uses_tcp_client_ip_not_reported_payload(monkeypatch):
    namespace = DeviceNamespace()
    upsert_calls = []

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "client_ip": "203.0.113.20",
        }

    async def fake_run_sync_in_executor(func, *args):
        upsert_calls.append((func, args))
        return True, "MacBook", None, "device-1"

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(namespace, "save_session", AsyncMock())
    monkeypatch.setattr(namespace, "enter_room", AsyncMock())
    monkeypatch.setattr(namespace, "_match_cloud_device", AsyncMock(return_value=None))
    monkeypatch.setattr(namespace, "_broadcast_device_online", AsyncMock())
    monkeypatch.setattr(
        namespace,
        "_sync_global_capabilities_to_registered_device",
        AsyncMock(),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        fake_run_sync_in_executor,
    )
    set_device_online = AsyncMock(return_value=True)
    monkeypatch.setattr(
        device_namespace.device_service, "set_device_online", set_device_online
    )

    result = await namespace.on_device_register(
        "sid-local",
        {
            "device_id": "hw-local",
            "name": "MacBook",
            "device_type": DeviceType.LOCAL.value,
            "executor_version": "1.8.5",
            "client_ip": "192.168.0.190",
        },
    )

    assert result == {
        "success": True,
        "device_id": "hw-local",
        "device_route_id": "device-1",
        "device_type": "local",
    }
    assert upsert_calls[0][1][3] == "203.0.113.20"
    assert upsert_calls[0][1][6] == "192.168.0.190"
    assert set_device_online.await_args.kwargs["client_ip"] == "203.0.113.20"
    assert (
        set_device_online.await_args.kwargs["runtime_transfer_host"] == "192.168.0.190"
    )


@pytest.mark.asyncio
async def test_device_register_passes_app_device_type_and_app_device_id(monkeypatch):
    namespace = DeviceNamespace()
    upsert_calls = []
    save_session = AsyncMock()
    enter_room = AsyncMock()

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "client_ip": "203.0.113.20",
        }

    async def fake_run_sync_in_executor(func, *args):
        upsert_calls.append((func, args))
        return True, "MacBook", None, "app-record-70"

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(namespace, "save_session", save_session)
    monkeypatch.setattr(namespace, "enter_room", enter_room)
    monkeypatch.setattr(namespace, "_match_cloud_device", AsyncMock(return_value=None))
    monkeypatch.setattr(namespace, "_broadcast_device_online", AsyncMock())
    monkeypatch.setattr(
        namespace,
        "_sync_global_capabilities_to_registered_device",
        AsyncMock(),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        fake_run_sync_in_executor,
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "set_device_online",
        AsyncMock(return_value=True),
    )
    reconcile = AsyncMock(return_value=0)
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.reconcile_device_executions",
        reconcile,
    )

    result = await namespace.on_device_register(
        "sid-app",
        {
            "device_id": "local-app-device",
            "name": "MacBook App",
            "device_type": DeviceType.APP.value,
            "executor_version": "1.8.5",
            "runtime_instance_id": "runtime-stable",
            "app_device_id": "local-app-device",
        },
    )
    if namespace._background_tasks:
        await asyncio.gather(*tuple(namespace._background_tasks))

    assert result == {
        "success": True,
        "device_id": "local-app-device",
        "device_route_id": "app-record-70",
        "device_type": "app",
    }
    assert len(upsert_calls) == 1
    assert upsert_calls[0][1][4] == DeviceType.APP.value
    assert upsert_calls[0][1][7] == "runtime-stable"
    assert upsert_calls[0][1][8] == "local-app-device"
    saved_session = save_session.await_args.args[1]
    assert saved_session["execution_target_id"] == "app-record-70"
    assert enter_room.await_args_list[-1].args == (
        "sid-app",
        "execution-target:7:app-record-70",
    )
    reconcile.assert_awaited_once_with(
        user_id=7,
        device_id="app-record-70",
    )
    assert saved_session["device_id"] == "app-record-70"
    assert saved_session["reported_device_id"] == "local-app-device"


@pytest.mark.asyncio
async def test_cloud_device_register_matches_cloud_device(monkeypatch):
    namespace = DeviceNamespace()
    match_cloud_device = AsyncMock(return_value="standalone-admin-device")
    run_sync_in_executor = AsyncMock()

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "client_ip": "198.18.0.1",
        }

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(namespace, "save_session", AsyncMock())
    monkeypatch.setattr(namespace, "enter_room", AsyncMock())
    monkeypatch.setattr(namespace, "_match_cloud_device", match_cloud_device)
    monkeypatch.setattr(namespace, "_broadcast_device_online", AsyncMock())
    monkeypatch.setattr(
        namespace,
        "_sync_global_capabilities_to_registered_device",
        AsyncMock(),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        run_sync_in_executor,
    )
    set_device_online = AsyncMock(return_value=True)
    monkeypatch.setattr(
        device_namespace.device_service, "set_device_online", set_device_online
    )

    result = await namespace.on_device_register(
        "sid-cloud",
        {
            "device_id": "standalone-admin-device",
            "name": "Standalone Device",
            "device_type": DeviceType.CLOUD.value,
            "executor_version": "1.8.5",
            "client_ip": "198.18.0.1",
        },
    )

    assert result == {
        "success": True,
        "device_id": "standalone-admin-device",
        "device_route_id": "standalone-admin-device",
        "device_type": "cloud",
    }
    match_cloud_device.assert_awaited_once_with(
        7,
        "198.18.0.1",
        "standalone-admin-device",
        None,
        "198.18.0.1",
        17888,
    )
    run_sync_in_executor.assert_not_awaited()
    set_device_online.assert_awaited_once()
    assert set_device_online.await_args.kwargs["runtime_transfer_port"] == 17888


def test_connection_rate_limit_tracks_attempt_window():
    namespace = DeviceNamespace()
    key = "ip:127.0.0.1"

    for _ in range(device_namespace.DEVICE_CONNECT_RATE_LIMIT_MAX_ATTEMPTS):
        assert namespace._is_connection_rate_limited(key, now=100.0) is False

    assert namespace._is_connection_rate_limited(key, now=100.0) is True

    reset_at = 100.0 + device_namespace.DEVICE_CONNECT_RATE_LIMIT_WINDOW_SECONDS + 0.1
    assert namespace._is_connection_rate_limited(key, now=reset_at) is False


@pytest.mark.asyncio
async def test_stale_disconnect_does_not_clear_newer_device_socket(monkeypatch):
    namespace = DeviceNamespace()

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "device_id": "device-1",
            "request_id": "req-1",
        }

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(return_value={"socket_id": "sid-new"}),
    )
    set_offline = AsyncMock()
    monkeypatch.setattr(
        device_namespace.device_service, "set_device_offline", set_offline
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(namespace, "_broadcast_device_offline", AsyncMock())

    await namespace.on_disconnect("sid-old")

    set_offline.assert_not_awaited()
    device_namespace.run_sync_in_executor.assert_not_awaited()
    namespace._broadcast_device_offline.assert_not_awaited()


@pytest.mark.asyncio
async def test_replacement_during_disconnect_cleanup_preserves_running_tasks(
    monkeypatch,
):
    namespace = DeviceNamespace()
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "d"}),
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(return_value={"socket_id": "old"}),
    )
    monkeypatch.setattr(device_namespace.asyncio, "sleep", AsyncMock())
    # The second read still observed the old socket. The atomic delete sees its replacement.
    remove = AsyncMock(return_value=False)
    monkeypatch.setattr(device_namespace.device_service, "set_device_offline", remove)
    fail_tasks = AsyncMock()
    monkeypatch.setattr(device_namespace, "run_sync_in_executor", fail_tasks)
    broadcast = AsyncMock()
    monkeypatch.setattr(namespace, "_broadcast_device_offline", broadcast)

    await namespace.on_disconnect("old")

    remove.assert_awaited_once_with(7, "d", "old")
    fail_tasks.assert_not_awaited()
    broadcast.assert_not_awaited()


@pytest.mark.asyncio
async def test_redis_failure_does_not_mark_device_offline(monkeypatch):
    namespace = DeviceNamespace()
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(
            return_value={
                "user_id": 7,
                "device_id": "device-1",
                "request_id": "req-1",
            }
        ),
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(side_effect=RuntimeError("Redis unavailable")),
    )
    set_offline = AsyncMock()
    monkeypatch.setattr(
        device_namespace.device_service, "set_device_offline", set_offline
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(namespace, "_broadcast_device_offline", AsyncMock())

    await namespace.on_disconnect("sid-old")

    set_offline.assert_not_awaited()
    device_namespace.run_sync_in_executor.assert_not_awaited()
    namespace._broadcast_device_offline.assert_not_awaited()


@pytest.mark.asyncio
async def test_stale_heartbeat_does_not_overwrite_newer_device_socket(monkeypatch):
    namespace = DeviceNamespace()

    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(
            return_value={
                "user_id": 7,
                "device_id": "device-1",
                "runtime_instance_id": "runtime-old",
            }
        ),
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(
            return_value={
                "socket_id": "sid-new",
                "runtime_instance_id": "runtime-new",
            }
        ),
    )
    refresh_heartbeat = AsyncMock()
    monkeypatch.setattr(
        device_namespace.device_service,
        "refresh_device_heartbeat",
        refresh_heartbeat,
    )

    result = await namespace.on_device_heartbeat(
        "sid-old",
        {
            "device_id": "device-1",
            "runtime_instance_id": "runtime-old",
            "runtime_features": {
                "schemaVersion": 1,
                "worktrees": {
                    "version": 1,
                    "managed": True,
                    "deferredPrepare": True,
                    "snapshots": True,
                    "restore": True,
                    "preflight": True,
                },
            },
        },
    )

    assert result == {"error": "Stale device connection"}
    refresh_heartbeat.assert_not_awaited()


@pytest.mark.asyncio
async def test_expired_heartbeat_waits_for_removal_and_checks_registration(monkeypatch):
    namespace = DeviceNamespace()
    identity_lock = asyncio.Lock()
    recovering = asyncio.Event()

    @asynccontextmanager
    async def lock(user_id):
        assert user_id == 7
        recovering.set()
        async with identity_lock:
            yield

    monkeypatch.setattr(device_namespace, "device_identity_lock", lock)
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "device-1"}),
    )
    monkeypatch.setattr(namespace, "save_session", AsyncMock())
    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "refresh_device_heartbeat",
        AsyncMock(return_value=False),
    )
    restore_online = AsyncMock()
    monkeypatch.setattr(
        device_namespace.device_service, "set_device_online", restore_online
    )
    lookup = AsyncMock(return_value=False)
    monkeypatch.setattr(device_namespace, "run_sync_in_executor", lookup)

    async with identity_lock:
        heartbeat = asyncio.create_task(
            namespace.on_device_heartbeat("sid-old", {"device_id": "device-1"})
        )
        await asyncio.wait_for(recovering.wait(), timeout=1)
        lookup.assert_not_awaited()

    assert await asyncio.wait_for(heartbeat, timeout=1) == {
        "error": "Device is not registered"
    }
    lookup.assert_awaited_once()
    restore_online.assert_not_awaited()


@pytest.mark.asyncio
async def test_transient_disconnect_rechecks_device_before_failing_tasks(monkeypatch):
    namespace = DeviceNamespace()

    async def fake_get_session(sid):
        return {
            "user_id": 7,
            "device_id": "device-1",
            "request_id": "req-1",
        }

    monkeypatch.setattr(namespace, "get_session", fake_get_session)
    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(
            side_effect=[
                {"socket_id": "sid-old"},
                {"socket_id": "sid-new"},
            ]
        ),
    )
    monkeypatch.setattr(device_namespace.asyncio, "sleep", AsyncMock())
    set_offline = AsyncMock()
    monkeypatch.setattr(
        device_namespace.device_service, "set_device_offline", set_offline
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(namespace, "_broadcast_device_offline", AsyncMock())

    await namespace.on_disconnect("sid-old")

    device_namespace.asyncio.sleep.assert_awaited_once()
    set_offline.assert_not_awaited()
    device_namespace.run_sync_in_executor.assert_not_awaited()
    namespace._broadcast_device_offline.assert_not_awaited()


@pytest.mark.asyncio
async def test_rejected_device_status_does_not_broadcast(monkeypatch):
    namespace = DeviceNamespace()
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "device-1"}),
    )
    update = AsyncMock(return_value=False)
    monkeypatch.setattr(
        device_namespace.device_service, "update_device_status_in_redis", update
    )
    broadcast = AsyncMock()
    monkeypatch.setattr(namespace, "_broadcast_device_status", broadcast)

    result = await namespace.on_device_status(
        "sid-old", {"device_id": "device-1", "status": "busy"}
    )

    assert result == {"error": "Stale device connection"}
    update.assert_awaited_once_with(7, "device-1", "busy", socket_id="sid-old")
    broadcast.assert_not_awaited()


@pytest.mark.asyncio
async def test_heartbeat_lookup_failure_returns_reconnect_ack(monkeypatch):
    from sqlalchemy.exc import SQLAlchemyError

    namespace = DeviceNamespace()
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "device-1"}),
    )
    monkeypatch.setattr(namespace, "save_session", AsyncMock())
    monkeypatch.setattr(
        device_namespace.device_service,
        "get_device_online_info",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(
        device_namespace.device_service,
        "refresh_device_heartbeat",
        AsyncMock(return_value=False),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        AsyncMock(side_effect=SQLAlchemyError("lookup unavailable")),
    )

    result = await namespace.on_device_heartbeat("sid", {"device_id": "device-1"})

    assert result == {
        "error": "Device identity operation is temporarily unavailable; reconnect to retry"
    }
