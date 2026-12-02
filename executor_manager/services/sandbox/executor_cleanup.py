# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Persist executor cleanup targets across runtime removal and request retries."""

import hashlib
import json

from redis import Redis, RedisError

from executor_manager.services.sandbox.binding_scripts import (
    BEGIN_CLEANUP,
    FINISH_CLEANUP,
)

CleanupTarget = tuple[int, str, bool]


class ExecutorCleanupRepository:
    def __init__(self, redis_client: Redis | None, manager_scope: str):
        if redis_client is None:
            raise RedisError("Executor cleanup storage is unavailable")
        self.redis = redis_client
        self.manager_scope = manager_scope

    def _executor_cleanup_key(self, executor_name: str, namespace: str) -> str:
        identity = hashlib.sha256(json.dumps([namespace, executor_name]).encode())
        return f"{self.manager_scope}:executor-cleanup:{identity.hexdigest()}"

    def get_pending_executor_cleanup(
        self, executor_name: str, namespace: str
    ) -> CleanupTarget | None:
        """Read the identity recorded before removing the runtime."""
        record = self.redis.get(self._executor_cleanup_key(executor_name, namespace))
        return self._decode_target(record) if record else None

    def begin_executor_cleanup(
        self, executor_name: str, namespace: str, target: CleanupTarget
    ) -> CleanupTarget:
        """Keep the original target when requests race or a caller retries."""
        record = self.redis.eval(
            BEGIN_CLEANUP,
            1,
            self._executor_cleanup_key(executor_name, namespace),
            json.dumps(target),
        )
        return self._decode_target(record)

    def finish_executor_cleanup(
        self, executor_name: str, namespace: str, target: CleanupTarget
    ) -> None:
        self.redis.eval(
            FINISH_CLEANUP,
            1,
            self._executor_cleanup_key(executor_name, namespace),
            json.dumps(target),
        )

    @staticmethod
    def _decode_target(record: str | bytes) -> CleanupTarget:
        task_id, container_id, sandbox = json.loads(record)
        return int(task_id), str(container_id), sandbox
