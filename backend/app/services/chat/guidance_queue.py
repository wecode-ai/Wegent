# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Redis-backed FIFO queue for Chat Shell guidance."""

import json
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from enum import IntEnum
from typing import Optional

from app.core.cache import cache_manager

DEFAULT_GUIDANCE_QUEUE_TTL_SECONDS = 60 * 60 * 24


class GuidanceAdmission(IntEnum):
    CLOSED = 0
    INSERTED = 1
    DUPLICATE = 2
    CANCELLED = 3


@dataclass
class GuidanceQueueItem:
    """A queued user guidance item for a running Chat Shell turn."""

    task_id: int
    subtask_id: int
    team_id: int
    user_id: int
    guidance_id: str
    message: str
    created_at: str

    def to_dict(self) -> dict:
        """Convert to JSON-serializable dict."""
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> "GuidanceQueueItem":
        """Create from dictionary."""
        return cls(
            task_id=int(data.get("task_id", 0)),
            subtask_id=int(data.get("subtask_id", 0)),
            team_id=int(data.get("team_id", 0)),
            user_id=int(data.get("user_id", 0)),
            guidance_id=str(data.get("guidance_id", "")),
            message=str(data.get("message", "")),
            created_at=str(data.get("created_at", "")),
        )


class GuidanceQueue:
    """Redis FIFO queue keyed by task and subtask."""

    def __init__(self, ttl_seconds: int = DEFAULT_GUIDANCE_QUEUE_TTL_SECONDS):
        self.ttl_seconds = ttl_seconds
        self._cache = cache_manager

    @staticmethod
    def key(task_id: int, subtask_id: int) -> str:
        """Return the Redis list key for a Chat Shell subtask."""
        return f"chat:guidance:{task_id}:{subtask_id}"

    async def enqueue(
        self,
        *,
        task_id: int,
        subtask_id: int,
        team_id: int,
        user_id: int,
        message: str,
        guidance_id: Optional[str] = None,
        active: bool = True,
        cancelled: bool = False,
    ) -> tuple[GuidanceQueueItem, GuidanceAdmission]:
        """Return the submitted item and its admission outcome."""
        item = GuidanceQueueItem(
            task_id=task_id,
            subtask_id=subtask_id,
            team_id=team_id,
            user_id=user_id,
            guidance_id=guidance_id or f"guidance-{uuid.uuid4().hex}",
            message=message,
            created_at=datetime.now(timezone.utc).isoformat(),
        )
        key = self.key(task_id, subtask_id)
        client = await self._cache._get_client()
        try:
            outcome = await client.eval(
                "if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return 2 end "
                "local closed = redis.call('HGET', KEYS[2], 'closed') "
                "if closed == 'cancelled' or ARGV[4] == 'cancelled' then return 3 end "
                "if closed or ARGV[4] ~= 'open' then return 0 end "
                "redis.call('RPUSH', KEYS[1], ARGV[2]) "
                "redis.call('HSET', KEYS[2], ARGV[1], '1') "
                "redis.call('EXPIRE', KEYS[1], ARGV[3]) "
                "redis.call('EXPIRE', KEYS[2], ARGV[3]) "
                "return 1",
                2,
                key,
                f"{{{key}}}:state",
                f"g:{user_id}:{item.guidance_id}",
                json.dumps(item.to_dict()).encode("utf-8"),
                self.ttl_seconds,
                "cancelled" if cancelled else "open" if active else "closed",
            )
        finally:
            await client.aclose()
        return item, GuidanceAdmission(outcome)

    async def reopen(self, *, task_id: int, subtask_id: int, cancelled: bool) -> None:
        """Settle any old guidance before admitting guidance for the new attempt."""
        await self._settle(
            task_id=task_id, subtask_id=subtask_id, cancelled=cancelled, reopen=True
        )

    async def consume(
        self, *, task_id: int, subtask_id: int
    ) -> Optional[GuidanceQueueItem]:
        """Pop the oldest guidance item, if any."""
        client = await self._cache._get_client()
        try:
            raw = await client.lpop(self.key(task_id, subtask_id))
        finally:
            await client.aclose()
        if raw is None:
            return None
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8")
        return GuidanceQueueItem.from_dict(json.loads(raw))

    async def expire_and_notify(
        self, *, task_id: int, subtask_id: int, cancelled: bool = False
    ) -> None:
        """Close admission and publish expiration before deleting pending guidance."""
        await self._settle(
            task_id=task_id, subtask_id=subtask_id, cancelled=cancelled, reopen=False
        )

    async def _settle(
        self, *, task_id: int, subtask_id: int, cancelled: bool, reopen: bool
    ) -> None:
        key = self.key(task_id, subtask_id)
        event = json.dumps(
            {
                "method": "emit",
                "event": "chat:guidance_expired",
                "namespace": "/chat",
                "room": f"task:{task_id}",
                "host_id": uuid.uuid4().hex,
                "data": [
                    {
                        "task_id": task_id,
                        "subtask_id": subtask_id,
                        "guidance_ids": [],
                        "cancelled": False,
                    }
                ],
            }
        )
        prefix, _, suffix = event.partition("[]")
        before_cancelled, _, suffix = suffix.partition("false")
        client = await self._cache._get_client()
        try:
            await client.eval(
                "if ARGV[5] == 'cancelled' then "
                "    redis.call('HSET', KEYS[2], 'closed', 'cancelled') "
                "else "
                "    redis.call('HSETNX', KEYS[2], 'closed', '1') "
                "end "
                "redis.call('EXPIRE', KEYS[2], ARGV[1]) "
                "local items = redis.call('LRANGE', KEYS[1], 0, -1) "
                "local ids = {} "
                "for _, raw in ipairs(items) do "
                "    local item = cjson.decode(raw) "
                "    local id = type(item) == 'table' and item.guidance_id "
                "    if type(id) == 'string' and id ~= '' then ids[#ids + 1] = id end "
                "end "
                "if #ids > 0 then "
                "    local cancelled = redis.call('HGET', KEYS[2], 'closed') == 'cancelled' "
                "    local event = ARGV[3] .. cjson.encode(ids) .. ARGV[4] .. tostring(cancelled) .. ARGV[6] "
                "    redis.call('PUBLISH', ARGV[2], event) "
                "end "
                "redis.call('DEL', KEYS[1]) "
                "if ARGV[7] == 'reopen' then redis.call('HDEL', KEYS[2], 'closed') end",
                2,
                key,
                f"{{{key}}}:state",
                self.ttl_seconds,
                "socketio",
                prefix,
                before_cancelled,
                "cancelled" if cancelled else "closed",
                suffix,
                "reopen" if reopen else "closed",
            )
        finally:
            await client.aclose()

    async def close_if_empty(self, *, task_id: int, subtask_id: int) -> bool:
        """Close admission when the package-mode execution has no more guidance."""
        key = self.key(task_id, subtask_id)
        client = await self._cache._get_client()
        try:
            return bool(
                await client.eval(
                    "if redis.call('LLEN', KEYS[1]) > 0 then return 0 end "
                    "redis.call('HSETNX', KEYS[2], 'closed', '1') "
                    "redis.call('EXPIRE', KEYS[2], ARGV[1]) "
                    "return 1",
                    2,
                    key,
                    f"{{{key}}}:state",
                    self.ttl_seconds,
                )
            )
        finally:
            await client.aclose()


guidance_queue = GuidanceQueue()
