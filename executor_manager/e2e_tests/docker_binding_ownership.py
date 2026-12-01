# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Check the Docker callback lease ownership contract against real Redis."""

import os
from uuid import uuid4

from redis import Redis

from executor_manager.services.sandbox.repository import SandboxRepository


def verify_ownership(repository: SandboxRepository, redis: Redis) -> None:
    task_id = -(uuid4().int % (1 << 52) + 1)
    key = f"task_executor:{task_id}"
    initial = {"container_id": "a" * 64, "callback_token": "b" * 64}
    current = {"container_id": "c" * 64, "callback_token": "d" * 64}
    try:
        assert repository.save_executor_binding(task_id, "initial", **initial)
        assert repository.save_executor_binding(task_id, "current", **current)
        assert redis.pexpire(key, 0), "Could not expire the callback lease fixture"
        assert redis.pttl(key) == -2

        # Stale inventory must not be allowed to acquire an expired lease.
        repository.renew_docker_callback_binding(
            task_id, "initial", initial["callback_token"], initial["container_id"]
        )
        assert repository.load_executor_binding(task_id) is None
        assert (
            repository.revoke_executor_binding(
                task_id,
                expected_executor_name="initial",
                expected_container_id=initial["container_id"],
            )
            is False
        )

        repository.renew_docker_callback_binding(
            task_id, "current", current["callback_token"], current["container_id"]
        )
        assert repository.load_executor_binding(task_id) == "current"
        assert (
            repository.load_executor_callback_token(task_id)
            == current["callback_token"]
        )
        assert redis.pttl(key) > 0
    finally:
        redis.delete(key, f"{key}:owner")


if __name__ == "__main__":
    with Redis.from_url(os.environ["REDIS_URL"], socket_timeout=2) as client:
        repository = SandboxRepository()
        verify_ownership(repository, client)
