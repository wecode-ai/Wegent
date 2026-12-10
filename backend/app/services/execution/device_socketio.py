# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Cross-process Socket.IO dispatch for device execution."""

import asyncio
import json
import uuid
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


async def close_device_task_session(
    user_id: int, device_id: str, task_id: int, timeout: float
) -> bool:
    """Close an online session or durably defer closure for an unreachable device."""
    from app.core.cache import cache_manager
    from app.services.execution.device_session_cleanup import defer_device_session_close

    if not await cache_manager.set_or_raise(
        f"task:delete-fence:{task_id}", 1, expire=_TASK_DELETE_FENCE_SECONDS
    ):
        raise ConnectionError("Device cleanup fence unavailable")
    socket_id = await device_session_socket(user_id, device_id)
    if socket_id:
        reply = await request_device_session_close(socket_id, task_id, timeout / 2)
        if reply is not None:
            return reply
    await defer_device_session_close(user_id, device_id, task_id)
    return True


async def device_session_socket(
    user_id: int,
    device_id: str,
    *,
    resolve_alias: bool = False,
) -> str | None:
    from app.services.device_service import device_service

    info = await device_service.get_device_online_info(user_id, device_id)
    socket_id = info and info.get("socket_id")
    if not socket_id and resolve_alias:
        from app.services.device.runtime_route import (
            RuntimeRouteError,
            runtime_route_resolver,
        )

        try:
            route = await runtime_route_resolver.resolve(
                user_id=user_id, submitted_device_id=device_id
            )
            socket_id = route.socket_id
        except RuntimeRouteError:
            return None
    return socket_id


async def request_device_session_close(
    socket_id: str, task_id: int, timeout: float
) -> bool | None:
    """Return None if this target cannot confirm the protocol's close result."""
    from socketio.exceptions import TimeoutError as SocketioTimeout

    from app.core.socketio import get_sio
    from app.core.socketio_redis import ObservedRedisManager

    payload = {"task_id": str(task_id), "require_close_confirmation": True}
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
    except (TimeoutError, SocketioTimeout):
        return None
    if not isinstance(result, dict):
        return False
    if result.get("success") is True and "closed" not in result:
        return None
    return result.get("success") is True and result.get("closed") is True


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
