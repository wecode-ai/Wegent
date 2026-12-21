# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Cross-process Socket.IO dispatch for device execution."""

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from enum import Enum, auto
from typing import Any

import redis

from app.core.config import settings

_REDIS_PUBLISH_TIMEOUT_SECONDS = 1.0
_TASK_DELETE_FENCE_SECONDS = 900
_PUBLISH_EXECUTION = """
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('PUBLISH', 'socketio', ARGV[1])
return 1
"""


class ProjectDeviceClose(Enum):
    CLOSED = auto()
    FAILED = auto()
    QUEUED = auto()
    QUEUED_AFTER_CLOSE = auto()


def _supports_project_task_close(info: Any) -> bool:
    if not isinstance(info, dict) or not info.get("socket_id"):
        return False
    features = info.get("runtime_features")
    return isinstance(features, dict) and features.get("projectTaskClose") is True


@dataclass
class ProjectDeviceRoutes:
    """One owner's historical route snapshot for a deletion batch."""

    aliases: dict[str, tuple[str, ...]] | None = None
    _alias_load: asyncio.Task[dict[str, tuple[str, ...]]] | None = field(
        default=None, init=False, repr=False
    )

    async def online(self, user_id: int, device_id: str) -> dict[str, Any] | None:
        from app.services.device.identity import (
            DeviceIdentityConflictError,
            owned_device_route_map,
            record_id_from_route,
        )
        from app.services.device.plugin_sync_io import run_plugin_sync_db
        from app.services.device_service import device_service

        info = await device_service.get_device_online_info(user_id, device_id)
        if info or record_id_from_route(device_id) is not None:
            return info
        if self.aliases is None:
            from app.db.session import SessionLocal

            def load_aliases() -> dict[str, tuple[str, ...]]:
                with SessionLocal() as db:
                    return owned_device_route_map(db, user_id)

            if self._alias_load is None:
                self._alias_load = asyncio.create_task(run_plugin_sync_db(load_aliases))
                self._alias_load.add_done_callback(self._observe_alias_load)
            self.aliases = await asyncio.shield(self._alias_load)
        routes = self.aliases.get(device_id, ())
        if len(routes) > 1:
            from app.core.cache import cache_manager

            keys = {
                device_service.generate_online_key(user_id, route) for route in routes
            }
            candidates = await cache_manager.mget_or_raise(list(keys))
            if any(
                _supports_project_task_close(candidate)
                for candidate in candidates.values()
            ):
                raise DeviceIdentityConflictError("Device cleanup route is ambiguous")
            # A legacy online candidate is enough to defer unfinished work.
            return next(
                (candidate for candidate in candidates.values() if candidate), None
            )
        if routes and routes[0] != device_id:
            return await device_service.get_device_online_info(user_id, routes[0])
        return None

    @staticmethod
    def _observe_alias_load(task: asyncio.Task[dict[str, tuple[str, ...]]]) -> None:
        # A batch may end before the last waiter observes a database failure.
        if not task.cancelled():
            task.exception()


async def close_project_task_devices(
    user_id: int,
    device_ids: set[str],
    task_id: int,
    token: str,
    timeout: float,
    routes: ProjectDeviceRoutes,
    *,
    task_finished: bool,
    current_device_id: str | None = None,
) -> ProjectDeviceClose:
    """Close supported online sessions and defer work that may still be running."""
    from app.core.cache import cache_manager
    from app.services.device.identity import DeviceIdentityConflictError

    fence = f"task:delete-fence:{task_id}"
    if not await cache_manager.set_or_raise(
        fence, {"claim": token}, expire=_TASK_DELETE_FENCE_SECONDS
    ):
        raise ConnectionError("Device cleanup fence unavailable")
    sockets: dict[str, None] = {}
    unfinished_targets = {current_device_id} if current_device_id else device_ids
    lookup_ids = device_ids if task_finished else device_ids | unfinished_targets
    for device_id in sorted(lookup_ids):
        try:
            info = await routes.online(user_id, device_id)
        except DeviceIdentityConflictError:
            return ProjectDeviceClose.FAILED
        if _supports_project_task_close(info):
            if device_id in device_ids:
                sockets[info["socket_id"]] = None
        elif not task_finished and device_id in unfinished_targets:
            await _release_project_close_fence(fence, token)
            return ProjectDeviceClose.QUEUED

    closed_sockets: set[str] = set()
    for socket_id in sockets:
        result = await _request_project_task_close(socket_id, task_id, timeout)
        if result is ProjectDeviceClose.QUEUED:
            if closed_sockets:
                return ProjectDeviceClose.QUEUED_AFTER_CLOSE
            await _release_project_close_fence(fence, token)
            return result
        if result is ProjectDeviceClose.FAILED:
            return result
        closed_sockets.add(socket_id)
    return ProjectDeviceClose.CLOSED


async def _release_project_close_fence(fence: str, token: str) -> None:
    from app.core.cache import cache_manager

    if not await cache_manager.delete_unless_json_field_changed(fence, "claim", token):
        raise ConnectionError("Device cleanup fence changed")


async def _request_project_task_close(
    socket_id: str, task_id: int, timeout: float
) -> ProjectDeviceClose:
    from socketio.exceptions import TimeoutError as SocketTimeout

    from app.core.socketio import get_sio
    from app.core.socketio_redis import ObservedRedisManager

    payload = {
        "task_id": str(task_id),
        "require_close_confirmation": True,
        "project_task_close": True,
    }
    sio = get_sio()
    try:
        if isinstance(sio.manager, ObservedRedisManager):
            result = await sio.manager.call_task_close(socket_id, payload, timeout)
        else:
            result = await sio.call(
                "task:close-session",
                payload,
                to=socket_id,
                namespace="/local-executor",
                timeout=timeout,
            )
    except (TimeoutError, SocketTimeout):
        return ProjectDeviceClose.FAILED
    if isinstance(result, dict):
        if (
            result.get("queued") is True
            and result.get("closed") is False
            and result.get("success") is False
        ):
            return ProjectDeviceClose.QUEUED
        if (
            result.get("success") is True
            and result.get("closed") is True
            and result.get("queued") is False
        ):
            return ProjectDeviceClose.CLOSED
    return ProjectDeviceClose.FAILED


async def publish_device_execution(
    *,
    event: str,
    namespace: str,
    room: str,
    payload: dict[str, Any],
) -> None:
    """Publish without blocking the application's event loop on Redis I/O."""

    def _publish() -> None:
        client = redis.from_url(
            settings.REDIS_URL,
            decode_responses=False,
            socket_timeout=_REDIS_PUBLISH_TIMEOUT_SECONDS,
            socket_connect_timeout=_REDIS_PUBLISH_TIMEOUT_SECONDS,
        )
        try:
            message = {
                "method": "emit",
                "event": event,
                "data": [payload],
                "namespace": namespace,
                "room": room,
                "host_id": uuid.uuid4().hex,
            }
            wire = json.dumps(message)
            task_id = payload.get("task_id")
            if event == "task:execute":
                accepted = client.eval(
                    _PUBLISH_EXECUTION, 1, f"task:delete-fence:{task_id}", wire
                )
                if not accepted:
                    raise RuntimeError("Task deletion prevents device execution")
            else:
                client.publish("socketio", wire)
        finally:
            client.close()

    await asyncio.wait_for(
        asyncio.to_thread(_publish),
        timeout=_REDIS_PUBLISH_TIMEOUT_SECONDS + 0.5,
    )
