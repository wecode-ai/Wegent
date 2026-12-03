# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Redis-backed FIFO queue for Chat Shell guidance."""

import json
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from typing import Optional

from app.core.cache import cache_manager

DEFAULT_GUIDANCE_QUEUE_TTL_SECONDS = 60 * 60 * 24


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
    ) -> tuple[GuidanceQueueItem | None, bool]:
        """Return the admitted item and whether this submission appended it."""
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
                "if ARGV[4] == '0' or redis.call('HEXISTS', KEYS[2], 'closed') == 1 "
                "then return 0 end "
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
                int(active),
            )
        finally:
            await client.aclose()
        return (item if outcome else None, outcome == 1)

    async def reopen(self, *, task_id: int, subtask_id: int) -> None:
        """Reopen admission for a retry that reuses the same subtask ID."""
        key = self.key(task_id, subtask_id)
        client = await self._cache._get_client()
        try:
            await client.hdel(f"{{{key}}}:state", "closed")
        finally:
            await client.aclose()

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

    async def expire(self, *, task_id: int, subtask_id: int) -> list[str]:
        """Close admission, drain pending guidance, and report its IDs."""
        key = self.key(task_id, subtask_id)
        client = await self._cache._get_client()
        try:
            raw_items = await client.eval(
                "redis.call('HSET', KEYS[2], 'closed', '1') "
                "redis.call('EXPIRE', KEYS[2], ARGV[1]) "
                "local items = redis.call('LRANGE', KEYS[1], 0, -1) "
                "redis.call('DEL', KEYS[1]) "
                "return items",
                2,
                key,
                f"{{{key}}}:state",
                self.ttl_seconds,
            )
        finally:
            await client.aclose()

        expired_ids: list[str] = []
        for raw in raw_items:
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8")
            data = json.loads(raw)
            guidance_id = data.get("guidance_id")
            if guidance_id:
                expired_ids.append(str(guidance_id))
        return expired_ids

    async def expire_and_notify(
        self, *, task_id: int, subtask_id: int, cancelled: bool = False
    ) -> None:
        """Notify the task room when an embedded turn expires pending guidance."""
        expired_ids = await self.expire(task_id=task_id, subtask_id=subtask_id)
        if not expired_ids:
            return
        from app.services.chat.webpage_ws_chat_emitter import (
            get_webpage_ws_emitter,
            safe_emit_in_main_loop,
        )

        emitter = get_webpage_ws_emitter()
        if emitter is not None:
            await safe_emit_in_main_loop(
                emitter.emit_guidance_expired,
                task_id,
                subtask_id,
                expired_ids,
                cancelled=cancelled,
            )

    async def close_if_empty(self, *, task_id: int, subtask_id: int) -> bool:
        """Close admission when the package-mode execution has no more guidance."""
        key = self.key(task_id, subtask_id)
        client = await self._cache._get_client()
        try:
            return bool(
                await client.eval(
                    "if redis.call('LLEN', KEYS[1]) > 0 then return 0 end "
                    "redis.call('HSET', KEYS[2], 'closed', '1') "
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
