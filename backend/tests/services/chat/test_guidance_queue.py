import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.chat.guidance_queue import GuidanceQueue, GuidanceQueueItem


class FakeRedis:
    def __init__(self) -> None:
        self.lists: dict[str, list[bytes]] = {}
        self.expirations: dict[str, int] = {}
        self.closed_queues: set[str] = set()
        self.admitted: set[tuple[str, str]] = set()
        self.closed = False

    async def rpush(self, key: str, value: bytes) -> int:
        self.lists.setdefault(key, []).append(value)
        return len(self.lists[key])

    async def lpop(self, key: str):
        values = self.lists.get(key, [])
        if not values:
            return None
        return values.pop(0)

    async def eval(self, _script, numkeys, key, state, *args):
        assert numkeys == 2
        if len(args) == 4:
            field, value, ttl, active = args
            if (state, field) in self.admitted:
                return 2
            if not active or state in self.closed_queues:
                return 0
            await self.rpush(key, value)
            self.admitted.add((state, field))
            self.expirations[key] = ttl
            return 1
        (ttl,) = args
        self.closed_queues.add(state)
        self.expirations[state] = ttl
        return self.lists.pop(key, [])

    async def expire(self, key: str, seconds: int) -> bool:
        self.expirations[key] = seconds
        return True

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_guidance_queue_consumes_fifo(monkeypatch) -> None:
    redis = FakeRedis()
    queue = GuidanceQueue(ttl_seconds=60)

    async def get_client():
        return redis

    monkeypatch.setattr(queue._cache, "_get_client", get_client)

    first, first_inserted = await queue.enqueue(
        task_id=1,
        subtask_id=2,
        team_id=3,
        user_id=4,
        message="first",
        guidance_id="g1",
    )
    second, second_inserted = await queue.enqueue(
        task_id=1,
        subtask_id=2,
        team_id=3,
        user_id=4,
        message="second",
        guidance_id="g2",
    )

    assert first and first.guidance_id == "g1" and first_inserted
    assert second and second.guidance_id == "g2" and second_inserted
    duplicate, inserted = await queue.enqueue(
        task_id=1,
        subtask_id=2,
        team_id=3,
        user_id=4,
        message="duplicate",
        guidance_id="g1",
    )
    assert duplicate and duplicate.guidance_id == "g1" and not inserted
    assert redis.expirations["chat:guidance:1:2"] == 60

    consumed_first = await queue.consume(task_id=1, subtask_id=2)
    consumed_second = await queue.consume(task_id=1, subtask_id=2)

    assert consumed_first is not None
    assert consumed_first.message == "first"
    assert consumed_second is not None
    assert consumed_second.message == "second"
    assert await queue.consume(task_id=1, subtask_id=2) is None


@pytest.mark.asyncio
async def test_embedded_guidance_queue_closes_and_notifies_the_task_room(
    monkeypatch,
) -> None:
    redis = FakeRedis()
    queue = GuidanceQueue(ttl_seconds=60)

    async def get_client():
        return redis

    monkeypatch.setattr(queue._cache, "_get_client", get_client)
    key = queue.key(task_id=1, subtask_id=2)
    redis.lists[key] = [
        json.dumps(
            GuidanceQueueItem(
                task_id=1,
                subtask_id=2,
                team_id=3,
                user_id=4,
                guidance_id="g1",
                message="first",
                created_at="now",
            ).to_dict()
        ).encode(),
        json.dumps({"guidance_id": "g2"}).encode(),
    ]

    emit = AsyncMock()
    monkeypatch.setattr(
        "app.services.chat.webpage_ws_chat_emitter.get_webpage_ws_emitter",
        lambda: SimpleNamespace(emit_guidance_expired=emit),
    )

    await queue.expire_and_notify(task_id=1, subtask_id=2, cancelled=True)
    await queue.expire_and_notify(task_id=1, subtask_id=2)

    emit.assert_awaited_once_with(1, 2, ["g1", "g2"], cancelled=True)
    assert key not in redis.lists
    assert f"{{{key}}}:state" in redis.closed_queues
    assert await queue.enqueue(
        task_id=1, subtask_id=2, team_id=3, user_id=4, message="after close"
    ) == (None, False)
