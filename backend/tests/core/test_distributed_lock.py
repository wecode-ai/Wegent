"""Strict owned locks coexist with the scheduler's availability policy."""

import asyncio
from unittest.mock import AsyncMock, Mock

import pytest
from redis import Redis
from redis.exceptions import ConnectionError

from app.core.distributed_lock import (
    DistributedLock,
    DistributedLockUnavailableError,
)


def test_owned_lock_rejects_unavailable_redis_without_changing_legacy_policy(
    monkeypatch,
):
    monkeypatch.setattr(DistributedLock, "redis_client", property(lambda _: None))
    locks = DistributedLock()

    with pytest.raises(DistributedLockUnavailableError):
        locks.owned_lock("wegent:plugin-write:17", expire_seconds=30)

    assert locks.acquire("scheduler-task", expire_seconds=30) is True


def test_owned_lock_uses_explicit_client_without_loading_scheduler_redis(monkeypatch):
    def unexpected_client(_):
        raise AssertionError("The scheduler Redis must not be used for plugin writes")

    monkeypatch.setattr(DistributedLock, "redis_client", property(unexpected_client))
    with Redis(host="unused.test") as client:
        lock = DistributedLock().owned_lock(
            "wegent:plugin-write:17",
            expire_seconds=30,
            blocking_timeout=0,
            redis_client=client,
        )

        assert lock.redis is client
        assert lock.name == "wegent:plugin-write:17"


def test_owned_lock_propagates_redis_failure_instead_of_granting_ownership(monkeypatch):
    with Redis(host="unused.test") as client:
        monkeypatch.setattr(client, "set", Mock(side_effect=ConnectionError("offline")))
        lock = DistributedLock().owned_lock(
            "wegent:plugin-write:17", expire_seconds=30, redis_client=client
        )

        with pytest.raises(ConnectionError):
            lock.acquire(token="owner-token")


@pytest.mark.asyncio
async def test_acquire_watchdog_context_async_propagates_outer_cancellation_during_watchdog_cleanup(
    monkeypatch,
):
    locks = DistributedLock()
    locks._async_redis_client = object()
    release_async = AsyncMock(return_value=True)
    monkeypatch.setattr(locks, "acquire_async", AsyncMock(return_value=True))
    monkeypatch.setattr(locks, "extend_async", AsyncMock(return_value=True))
    monkeypatch.setattr(locks, "release_async", release_async)

    entered_body = asyncio.Event()
    body_can_exit = asyncio.Event()
    exited_normally = False

    async def runner() -> None:
        nonlocal exited_normally
        async with locks.acquire_watchdog_context_async(
            "example-lock",
            expire_seconds=30,
            extend_interval_seconds=10,
        ) as acquired:
            assert acquired is True
            entered_body.set()
            await body_can_exit.wait()
        exited_normally = True

    task = asyncio.create_task(runner())
    await entered_body.wait()
    body_can_exit.set()
    # Advance runner past the body so it suspends on `await watchdog_task`.
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert exited_normally is False
    release_async.assert_awaited_once_with("example-lock")


@pytest.mark.asyncio
async def test_acquire_watchdog_context_async_exits_normally_when_watchdog_cancelled_before_first_tick(
    monkeypatch,
):
    locks = DistributedLock()
    locks._async_redis_client = object()
    release_async = AsyncMock(return_value=True)
    monkeypatch.setattr(locks, "acquire_async", AsyncMock(return_value=True))
    monkeypatch.setattr(locks, "extend_async", AsyncMock(return_value=True))
    monkeypatch.setattr(locks, "release_async", release_async)

    async with locks.acquire_watchdog_context_async(
        "example-lock",
        expire_seconds=30,
        extend_interval_seconds=10,
    ) as acquired:
        assert acquired is True

    release_async.assert_awaited_once_with("example-lock")


@pytest.mark.asyncio
async def test_acquire_watchdog_context_async_propagates_outer_cancellation_simultaneous_with_unstarted_watchdog_cancel(
    monkeypatch,
):
    locks = DistributedLock()
    locks._async_redis_client = object()
    release_async = AsyncMock(return_value=True)
    monkeypatch.setattr(locks, "acquire_async", AsyncMock(return_value=True))
    monkeypatch.setattr(locks, "extend_async", AsyncMock(return_value=True))
    monkeypatch.setattr(locks, "release_async", release_async)

    exited_normally = False

    async def runner() -> None:
        nonlocal exited_normally
        async with locks.acquire_watchdog_context_async(
            "example-lock",
            expire_seconds=30,
            extend_interval_seconds=10,
        ) as acquired:
            assert acquired is True
            # No await in body: watchdog_task is cancelled before its first tick
            # (`watchdog_task.cancelled() == True`) right as we suspend in finally.
        exited_normally = True

    task = asyncio.create_task(runner())
    # One tick runs runner through the empty body into finally's gather(watchdog_task).
    await asyncio.sleep(0)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert exited_normally is False
    release_async.assert_awaited_once_with("example-lock")
