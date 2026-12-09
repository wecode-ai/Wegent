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
_PUBLISH_DELETION = """
redis.call('SET', KEYS[1], '1', 'EX', ARGV[2])
return redis.call('PUBLISH', 'socketio', ARGV[1])
"""


async def publish_device_execution(
    *,
    event: str,
    namespace: str,
    room: str,
    payload: dict[str, Any],
    deletion_fence: bool = False,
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
            if deletion_fence:
                receivers = client.eval(
                    _PUBLISH_DELETION,
                    1,
                    f"task:delete-fence:{task_id}",
                    wire,
                    _TASK_DELETE_FENCE_SECONDS,
                )
                if not receivers:
                    raise RuntimeError(
                        "No Socket.IO listener accepted device session cleanup"
                    )
            elif event == "task:execute":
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
