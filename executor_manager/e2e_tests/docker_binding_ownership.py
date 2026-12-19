# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Check the Docker callback lease ownership contract against real Redis."""

import asyncio
import os
from uuid import uuid4

from redis import Redis

from executor_manager.services.sandbox.repository import SandboxRepository


async def verify_ownership(repository: SandboxRepository, redis: Redis) -> None:
    task_id = -(uuid4().int % (1 << 52) + 1)
    key = f"task_executor:{task_id}"
    initial_id, initial_token = "a" * 64, "b" * 64
    current_id, current_token = "c" * 64, "d" * 64
    try:
        assert repository.save_executor_binding(
            task_id, "initial", container_id=initial_id, callback_token=initial_token
        )
        assert repository.save_executor_binding(
            task_id, "current", container_id=current_id, callback_token=current_token
        )
        assert redis.pexpire(key, 0), "Could not expire the callback lease fixture"
        assert redis.pttl(key) == -2

        # Stale inventory must not be allowed to acquire an expired lease.
        await repository.renew_docker_callback_bindings(
            [(task_id, "initial", initial_token, initial_id, False)]
        )
        assert repository.load_executor_binding(task_id) is None
        assert (
            repository.revoke_executor_binding(
                task_id,
                expected_executor_name="initial",
                expected_container_id=initial_id,
            )
            is False
        )

        await repository.renew_docker_callback_bindings(
            [(task_id, "current", current_token, current_id, False)]
        )
        assert repository.load_executor_binding(task_id) == "current"
        assert repository.load_executor_callback_token(task_id) == current_token
        assert redis.pttl(key) > 0
    finally:
        redis.delete(key, f"{key}:owner")


async def main() -> None:
    with Redis.from_url(os.environ["REDIS_URL"], socket_timeout=2) as client:
        repository = SandboxRepository()
        await verify_ownership(repository, client)


if __name__ == "__main__":
    asyncio.run(main())
