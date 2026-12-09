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
    """Fence new execution and wait for the registered target to confirm closure."""
    from app.core.cache import cache_manager
    from app.core.socketio import get_sio
    from app.core.socketio_redis import ObservedRedisManager
    from app.services.device_service import device_service

    if not await cache_manager.set_or_raise(
        f"task:delete-fence:{task_id}", 1, expire=_TASK_DELETE_FENCE_SECONDS
    ):
        raise ConnectionError("Device cleanup fence unavailable")
    info = await device_service.get_device_online_info(user_id, device_id)
    socket_id = info and info.get("socket_id")
    if not socket_id:
        return False
    payload = {"task_id": str(task_id), "require_close_confirmation": True}
    sio = get_sio()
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
    return (
        isinstance(result, dict)
        and result.get("success") is True
        and result.get("closed") is True
    )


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
