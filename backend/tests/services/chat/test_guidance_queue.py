import json

import pytest

from app.services.chat.guidance_queue import (
    GuidanceAdmission,
    GuidanceQueue,
    GuidanceQueueItem,
)


class FakeRedis:
    def __init__(self) -> None:
        self.lists: dict[str, list[bytes]] = {}
        self.expirations: dict[str, int] = {}
        self.closed_queues: dict[str, str] = {}
        self.admitted: set[tuple[str, str]] = set()
        self.events: list[dict] = []
        self.publish_error = False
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
            field, value, ttl, turn = args
            if (state, field) in self.admitted:
                return 2
            if turn == "cancelled" or self.closed_queues.get(state) == "cancelled":
                return 3
            if turn != "open" or state in self.closed_queues:
                return 0
            await self.rpush(key, value)
            self.admitted.add((state, field))
            self.expirations[key] = ttl
            return 1
        ttl, channel, prefix, before_cancelled, turn, suffix, next_admission = args
        if turn == "cancelled":
            self.closed_queues[state] = turn
        else:
            self.closed_queues.setdefault(state, turn)
        self.expirations[state] = ttl
        items = self.lists.get(key, [])
        if items:
            if self.publish_error:
                raise ConnectionError("Redis publish failed")
            assert channel == "socketio"
            ids = [json.loads(raw)["guidance_id"] for raw in items]
            cancelled = self.closed_queues[state] == "cancelled"
            self.events.append(
                json.loads(
                    prefix
                    + json.dumps(ids)
                    + before_cancelled
                    + json.dumps(cancelled)
                    + suffix
                )
            )
        self.lists.pop(key, None)
        if next_admission == "reopen":
            self.closed_queues.pop(state, None)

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

    assert first.guidance_id == "g1" and first_inserted == GuidanceAdmission.INSERTED
    assert second.guidance_id == "g2" and second_inserted == GuidanceAdmission.INSERTED
    duplicate, inserted = await queue.enqueue(
        task_id=1,
        subtask_id=2,
        team_id=3,
        user_id=4,
        message="duplicate",
        guidance_id="g1",
    )
    assert duplicate.guidance_id == "g1" and inserted == GuidanceAdmission.DUPLICATE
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

    redis.publish_error = True
    with pytest.raises(ConnectionError):
        await queue.expire_and_notify(task_id=1, subtask_id=2, cancelled=True)
    assert len(redis.lists[key]) == 2
    redis.publish_error = False

    await queue.expire_and_notify(task_id=1, subtask_id=2)
    await queue.expire_and_notify(task_id=1, subtask_id=2)

    assert len(redis.events) == 1
    assert redis.events[0]["room"] == "task:1"
    assert redis.events[0]["data"] == [
        {"task_id": 1, "subtask_id": 2, "guidance_ids": ["g1", "g2"], "cancelled": True}
    ]
    assert key not in redis.lists
    assert f"{{{key}}}:state" in redis.closed_queues
    _, admission = await queue.enqueue(
        task_id=1, subtask_id=2, team_id=3, user_id=4, message="after close"
    )
    assert admission == GuidanceAdmission.CANCELLED

    redis.lists[key] = [json.dumps({"guidance_id": "g3"}).encode()]
    redis.publish_error = True
    with pytest.raises(ConnectionError):
        await queue.reopen(task_id=1, subtask_id=2, cancelled=True)
    assert key in redis.lists
    assert redis.closed_queues[f"{{{key}}}:state"] == "cancelled"

    redis.publish_error = False
    await queue.reopen(task_id=1, subtask_id=2, cancelled=True)
    assert len(redis.events) == 2
    assert redis.events[-1]["data"][0]["guidance_ids"] == ["g3"]
    assert redis.events[-1]["data"][0]["cancelled"] is True
    assert await queue.consume(task_id=1, subtask_id=2) is None
    _, admission = await queue.enqueue(
        task_id=1, subtask_id=2, team_id=3, user_id=4, message="new attempt"
    )
    assert admission == GuidanceAdmission.INSERTED
