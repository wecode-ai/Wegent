# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Distributed lock implementation using Redis for backend services.

This module provides Redis-based distributed locking for coordinating
operations across multiple service instances, such as Flow scheduler tasks.

Usage:
    from app.core.distributed_lock import distributed_lock

    # Acquire lock with context manager
    with distributed_lock.acquire_context("check_due_flows", expire_seconds=120) as acquired:
        if acquired:
            # Do work while holding the lock
            pass
        else:
            # Another instance is already doing this work
            pass

    # Or use acquire/release directly
    if distributed_lock.acquire("my_task", expire_seconds=60):
        try:
            # Do work
            pass
        finally:
            distributed_lock.release("my_task")

Correctness-sensitive writers use ``owned_lock`` with a complete Redis key.
It returns a redis-py Lock with token-checked release/renewal and propagates
Redis errors. Its lifetime must include the database commit or rollback.
"""

import asyncio
import logging
from contextlib import asynccontextmanager, contextmanager
from threading import Event, Thread
from typing import AsyncGenerator, Generator, Optional, Protocol

import redis
from redis.asyncio import Redis as AsyncRedis
from redis.lock import Lock

from app.core.config import settings

logger = logging.getLogger(__name__)

# Lock key prefix
LOCK_KEY_PREFIX = "wegent:lock:"


class DistributedLockUnavailableError(RuntimeError):
    """Redis is unavailable for an operation requiring mutual exclusion."""


class OwnedLease(Protocol):
    def owned(self) -> bool: ...


def check_lease_ownership(lease: OwnedLease) -> bool:
    """Distinguish a lost lease from an unavailable ownership check."""
    try:
        return lease.owned()
    except redis.exceptions.RedisError as exc:
        raise DistributedLockUnavailableError(
            "Unable to confirm lease ownership"
        ) from exc


class DistributedLock:
    """
    Redis-based distributed lock for multi-instance coordination.

    Uses Redis SET NX (set if not exists) with expiration for safe locking.
    This prevents multiple Celery workers from processing the same periodic
    task concurrently.
    """

    def __init__(self):
        """Initialize the distributed lock with lazy Redis client loading."""
        self._redis_client: Optional[redis.Redis] = None
        self._async_redis_client: Optional[AsyncRedis] = None

    @property
    def redis_client(self) -> Optional[redis.Redis]:
        """Lazy-load Redis client from settings."""
        if self._redis_client is None:
            try:
                redis_url = getattr(settings, "CELERY_BROKER_URL", None) or getattr(
                    settings, "REDIS_URL", None
                )
                if redis_url:
                    self._redis_client = redis.from_url(
                        redis_url,
                        decode_responses=True,
                        socket_timeout=5,
                        socket_connect_timeout=5,
                    )
                    # Test connection
                    self._redis_client.ping()
            except Exception as e:
                logger.warning(f"[DistributedLock] Failed to connect to Redis: {e}")
                self._redis_client = None
        return self._redis_client

    def owned_lock(
        self,
        lock_key: str,
        *,
        expire_seconds: float = 60,
        blocking_timeout: float = 0,
        redis_client: Optional[redis.Redis] = None,
    ) -> Lock:
        """Build a token-owned lock; Redis failures must reach the caller.

        ``lock_key`` is the complete key, allowing different runtimes to share
        one protocol. An explicit client preserves the caller's Redis database
        and command timeouts. The caller acquires the returned lock and keeps
        it until its transaction ends. Redis-py's Lock checks its owner token
        atomically when renewing or releasing it, including across threads.
        """
        client = redis_client if redis_client is not None else self.redis_client
        if client is None:
            raise DistributedLockUnavailableError("Redis client is unavailable")
        return client.lock(
            lock_key,
            timeout=expire_seconds,
            blocking_timeout=blocking_timeout,
            thread_local=False,
        )

    @contextmanager
    def owned_watchdog_context(
        self,
        lock_name: str,
        *,
        expire_seconds: int = 120,
        extend_interval_seconds: int = 30,
    ) -> Generator[Lock | None, None, None]:
        """Renew an owner-token lease and fail closed when Redis is unavailable.

        Callers must also check ``lease.owned()`` before committing a fenced
        write. Release and renewal can never affect a replacement owner's lock.
        """
        if extend_interval_seconds < 0:
            raise ValueError("Lease renewal interval must be nonnegative")
        lease = self.owned_lock(
            f"{LOCK_KEY_PREFIX}{lock_name}", expire_seconds=expire_seconds
        )
        if not lease.acquire(blocking=False):
            yield None
            return
        stopped = Event()

        def renew() -> None:
            while not stopped.wait(extend_interval_seconds):
                try:
                    lease.extend(expire_seconds, replace_ttl=True)
                except redis.exceptions.RedisError:
                    logger.warning("Lost owned lease %s", lock_name, exc_info=True)
                    return

        watchdog = None
        if 0 < extend_interval_seconds < expire_seconds:
            watchdog = Thread(target=renew, daemon=True)
            watchdog.start()
        try:
            yield lease
        finally:
            if watchdog is not None:
                stopped.set()
                watchdog.join(timeout=1)
            try:
                lease.release()
            except redis.exceptions.LockNotOwnedError:
                logger.warning("Lease %s expired before release", lock_name)
            except redis.exceptions.RedisError:
                logger.warning(
                    "Unable to release lease %s; allowing it to expire",
                    lock_name,
                    exc_info=True,
                )

    def acquire(self, lock_name: str, expire_seconds: int = 60) -> bool:
        """
        Acquire a distributed lock.

        Args:
            lock_name: Name of the lock (will be prefixed with LOCK_KEY_PREFIX)
            expire_seconds: Lock expiration time in seconds (default 60s).
                           The lock will auto-expire after this time to prevent
                           deadlocks if the holder crashes.

        Returns:
            True if lock acquired, False if already held by another instance
        """
        if self.redis_client is None:
            # If Redis is not available, allow the operation to proceed
            # (single instance mode or degraded mode)
            logger.debug(f"[DistributedLock] Redis not available, allowing {lock_name}")
            return True

        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        try:
            # SET key value NX EX seconds - only set if not exists
            result = self.redis_client.set(lock_key, "1", nx=True, ex=expire_seconds)
            if result:
                logger.debug(f"[DistributedLock] Acquired lock: {lock_name}")
            else:
                logger.debug(
                    f"[DistributedLock] Lock {lock_name} already held by another instance"
                )
            return result is True
        except Exception as e:
            logger.error(f"[DistributedLock] Failed to acquire lock {lock_name}: {e}")
            # On error, allow operation to proceed (fail-open for availability)
            return True

    def release(self, lock_name: str) -> bool:
        """
        Release a distributed lock.

        Args:
            lock_name: Name of the lock to release

        Returns:
            True if released successfully, False otherwise
        """
        if self.redis_client is None:
            return True

        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        try:
            self.redis_client.delete(lock_key)
            logger.debug(f"[DistributedLock] Released lock: {lock_name}")
            return True
        except Exception as e:
            logger.error(f"[DistributedLock] Failed to release lock {lock_name}: {e}")
            return False

    def extend(self, lock_name: str, expire_seconds: int = 60) -> bool:
        """
        Extend the expiration time of a held lock.

        Useful for long-running operations that may exceed the initial lock timeout.

        Args:
            lock_name: Name of the lock to extend
            expire_seconds: New expiration time in seconds

        Returns:
            True if extended successfully, False otherwise
        """
        if self.redis_client is None:
            return True

        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        try:
            result = self.redis_client.expire(lock_key, expire_seconds)
            return result is True
        except Exception as e:
            logger.error(f"[DistributedLock] Failed to extend lock {lock_name}: {e}")
            return False

    def is_locked(self, lock_name: str) -> bool:
        """
        Check if a lock is currently held.

        Args:
            lock_name: Name of the lock to check

        Returns:
            True if locked, False otherwise
        """
        if self.redis_client is None:
            return False

        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        try:
            return self.redis_client.exists(lock_key) > 0
        except Exception as e:
            logger.error(f"[DistributedLock] Failed to check lock {lock_name}: {e}")
            return False

    @contextmanager
    def acquire_context(
        self, lock_name: str, expire_seconds: int = 60
    ) -> Generator[bool, None, None]:
        """
        Context manager for acquiring and releasing a lock.

        Usage:
            with distributed_lock.acquire_context("my_task", 120) as acquired:
                if acquired:
                    # Do work
                    pass

        Args:
            lock_name: Name of the lock
            expire_seconds: Lock expiration time

        Yields:
            True if lock was acquired, False otherwise
        """
        acquired = self.acquire(lock_name, expire_seconds)
        try:
            yield acquired
        finally:
            if acquired:
                self.release(lock_name)

    @contextmanager
    def acquire_watchdog_context(
        self,
        lock_name: str,
        expire_seconds: int = 60,
        extend_interval_seconds: int = 30,
    ) -> Generator[bool, None, None]:
        """
        Acquire a lock and keep extending it in the background.

        This is useful for long-running tasks whose execution time is unknown.
        If the process exits unexpectedly, the watchdog thread also stops and
        the lock will expire naturally after expire_seconds.
        """
        acquired = self.acquire(lock_name, expire_seconds)
        stop_event = Event()
        watchdog_thread: Optional[Thread] = None

        if (
            acquired
            and self.redis_client is not None
            and extend_interval_seconds > 0
            and extend_interval_seconds < expire_seconds
        ):

            def _watchdog() -> None:
                while not stop_event.wait(extend_interval_seconds):
                    self.extend(lock_name, expire_seconds)

            watchdog_thread = Thread(
                target=_watchdog,
                name=f"distributed-lock-watchdog:{lock_name}",
                daemon=True,
            )
            watchdog_thread.start()

        try:
            yield acquired
        finally:
            stop_event.set()
            if watchdog_thread is not None:
                watchdog_thread.join(timeout=1)
            if acquired:
                self.release(lock_name)

    @property
    def async_redis_client(self) -> Optional[AsyncRedis]:
        """Lazy-load async Redis client from settings."""
        if self._async_redis_client is None:
            try:
                redis_url = getattr(settings, "CELERY_BROKER_URL", None) or getattr(
                    settings, "REDIS_URL", None
                )
                if redis_url:
                    self._async_redis_client = AsyncRedis.from_url(
                        redis_url,
                        decode_responses=True,
                        socket_timeout=5,
                        socket_connect_timeout=5,
                    )
            except Exception as e:
                logger.warning(
                    f"[DistributedLock] Failed to create async Redis client: {e}"
                )
                self._async_redis_client = None
        return self._async_redis_client

    async def acquire_async(self, lock_name: str, expire_seconds: int = 60) -> bool:
        """Acquire a distributed lock asynchronously."""
        if self.async_redis_client is None:
            logger.debug(
                f"[DistributedLock] Async Redis not available, allowing {lock_name}"
            )
            return True

        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        try:
            result = await self.async_redis_client.set(
                lock_key, "1", nx=True, ex=expire_seconds
            )
            if result:
                logger.debug(f"[DistributedLock] Acquired async lock: {lock_name}")
            else:
                logger.debug(
                    f"[DistributedLock] Async lock {lock_name} already held by another instance"
                )
            return result is True
        except Exception as e:
            logger.error(
                f"[DistributedLock] Failed to acquire async lock {lock_name}: {e}"
            )
            return True

    async def release_async(self, lock_name: str) -> bool:
        """Release a distributed lock asynchronously."""
        if self.async_redis_client is None:
            return True

        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        try:
            await self.async_redis_client.delete(lock_key)
            logger.debug(f"[DistributedLock] Released async lock: {lock_name}")
            return True
        except Exception as e:
            logger.error(
                f"[DistributedLock] Failed to release async lock {lock_name}: {e}"
            )
            return False

    async def extend_async(self, lock_name: str, expire_seconds: int = 60) -> bool:
        """Extend the expiration time of a held lock asynchronously."""
        if self.async_redis_client is None:
            return True

        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        try:
            result = await self.async_redis_client.expire(lock_key, expire_seconds)
            return result is True
        except Exception as e:
            logger.error(
                f"[DistributedLock] Failed to extend async lock {lock_name}: {e}"
            )
            return False

    @asynccontextmanager
    async def acquire_watchdog_context_async(
        self,
        lock_name: str,
        expire_seconds: int = 60,
        extend_interval_seconds: int = 30,
    ) -> AsyncGenerator[bool, None]:
        """Acquire a lock and keep extending it with an async watchdog task."""
        acquired = await self.acquire_async(lock_name, expire_seconds)
        watchdog_task: Optional[asyncio.Task] = None

        if (
            acquired
            and self.async_redis_client is not None
            and extend_interval_seconds > 0
            and extend_interval_seconds < expire_seconds
        ):

            async def _watchdog() -> None:
                try:
                    while True:
                        await asyncio.sleep(extend_interval_seconds)
                        await self.extend_async(lock_name, expire_seconds)
                except asyncio.CancelledError:
                    pass

            watchdog_task = asyncio.create_task(_watchdog())

        try:
            yield acquired
        finally:
            if watchdog_task is not None:
                watchdog_task.cancel()
                try:
                    await watchdog_task
                except asyncio.CancelledError:
                    pass
            if acquired:
                await self.release_async(lock_name)


# Singleton instance
distributed_lock = DistributedLock()
