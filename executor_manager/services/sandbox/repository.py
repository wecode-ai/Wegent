# SPDX-FileCopyrightText: 2025 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Repository layer for Sandbox and Execution persistence.

This module encapsulates all Redis data access for sandbox and execution
objects, separating persistence logic from business logic in SandboxManager.

Redis Data Structure:
- Session Hash: wegent-sandbox-session:{task_id}
  - __sandbox__ field: Sandbox metadata JSON
  - {subtask_id} fields: Execution data JSON
  - TTL: session_hash_ttl (longer than redis_ttl to ensure GC can load data)
- Active Sandboxes ZSet: wegent-sandbox:active:{manager_scope}
  (score = last_activity timestamp)
  - GC uses redis_ttl to determine which sandboxes are expired

GC Design:
- GC runs every GC_INTERVAL (default 3600s) to clean up expired sandboxes
- Sandboxes are considered expired if last_activity > redis_ttl (default 86400s)
- Session hash has TTL = session_hash_ttl = redis_ttl + GC_INTERVAL + buffer
- This ensures GC can still load sandbox data even when it's marked as expired
"""

import hashlib
import json
import re
import time
from contextlib import suppress
from typing import Any, Dict, List, Optional, Tuple

import redis
import redis.asyncio as aioredis

from executor_manager.common.config import get_config
from executor_manager.common.distributed_lock import LOCK_KEY_PREFIX
from executor_manager.common.redis_factory import RedisClientFactory
from executor_manager.common.singleton import SingletonMeta
from executor_manager.models.sandbox import (
    WORKSPACE_RESTORE_PENDING,
    Execution,
    ExecutionStatus,
    Sandbox,
    SandboxStatus,
)
from executor_manager.services.sandbox.binding_scripts import (
    RENEW_DOCKER_BINDING,
    REVOKE_BINDING,
)
from shared.logger import setup_logger

logger = setup_logger(__name__)

# Redis key prefixes
SESSION_HASH_PREFIX = "wegent-sandbox-session:"
SANDBOX_FIELD_NAME = "__sandbox__"
LEGACY_ACTIVE_SANDBOXES_ZSET = "wegent-sandbox:active"
ACTIVE_SANDBOXES_ZSET_PREFIX = f"{LEGACY_ACTIVE_SANDBOXES_ZSET}:"
E2B_SANDBOX_ID_INDEX_PREFIX = "wegent-sandbox-e2b-index:"

_EXTEND_CURRENT_SESSION_TTL = """
local raw = redis.call("HGET", KEYS[1], ARGV[1])
if not raw then return 0 end
local current = cjson.decode(raw)
if current.created_at ~= tonumber(ARGV[2]) or current.container_name ~= ARGV[3] then
    return 0
end
local ttl = redis.call("TTL", KEYS[1])
if ttl >= 0 and ttl < tonumber(ARGV[4]) then
    return redis.call("EXPIRE", KEYS[1], ARGV[4])
end
return 0
"""

# Status updates must not recreate a deleted session. Checking and writing in
# one Redis operation also avoids losing valid updates during a keep-alive.
_SAVE_EXECUTION_FOR_RUNTIME = """
local raw = redis.call("HGET", KEYS[1], ARGV[1])
if not raw then
    return 0
end
local sandbox = cjson.decode(raw)
if sandbox.created_at ~= tonumber(ARGV[2]) or sandbox.container_name ~= ARGV[3]
    or sandbox.status == "terminating" or sandbox.status == "terminated" then
    return 0
end
if ARGV[7] ~= "" then
    if redis.call("GET", KEYS[2]) ~= ARGV[7] then
        return 0
    end
end
if ARGV[7] == "" or ARGV[8] ~= "" then
    local current_raw = redis.call("HGET", KEYS[1], ARGV[4])
    if not current_raw then
        return 0
    end
    local current = cjson.decode(current_raw)
    local updated = cjson.decode(ARGV[5])
    if current.execution_id ~= updated.execution_id
        or (ARGV[8] ~= "" and current.status ~= ARGV[8]) then
        return 0
    end
    if updated.status == "running" and sandbox.status ~= "running" then
        return 0
    end
    if updated.status == "running" and current.status ~= "pending"
        and (current.status ~= "running" or current.started_at ~= updated.started_at) then
        return 0
    end
    if updated.status == "running" and current.status == "pending"
        and type(current.metadata) == "table" and type(current.metadata.admission_deadline) == "number"
        and tonumber(redis.call("TIME")[1]) >= current.metadata.admission_deadline then
        return 0
    end
end
redis.call("HSET", KEYS[1], ARGV[4], ARGV[5])
redis.call("EXPIRE", KEYS[1], ARGV[6])
return 1
"""

_SAVE_SANDBOX_WHILE_OWNED = """
if redis.call("GET", KEYS[2]) ~= ARGV[1] then
    return 0
end
local raw = redis.call("HGET", KEYS[1], ARGV[2])
local updated = cjson.decode(ARGV[3])
if ARGV[7] == "reserve" then
    if (raw == false) ~= (ARGV[8] == "") then return 0 end
    if raw then
        local current = cjson.decode(raw)
        if current.created_at ~= tonumber(ARGV[8]) or current.container_name ~= ARGV[9] then
            return 0
        end
    end
else
    if not raw then return 0 end
    local current = cjson.decode(raw)
    if current.created_at ~= updated.created_at or current.container_name ~= ARGV[9] then
        return 0
    end
    if current.status == "terminated"
        or (current.status == "terminating" and updated.status ~= "terminating") then
        return 0
    end
end
redis.call("ZADD", KEYS[3], ARGV[6], ARGV[5])
redis.call("ZREM", KEYS[4], ARGV[5])
redis.call("HSET", KEYS[1], ARGV[2], ARGV[3])
redis.call("EXPIRE", KEYS[1], ARGV[4])
if #KEYS == 5 then
    redis.call("SETEX", KEYS[5], ARGV[4], ARGV[5])
end
return 1
"""


class ExecutionStorageUnavailable(RuntimeError):
    """A runtime persistence operation failed to reach storage."""


def _build_active_sandboxes_zset(manager_scope: str) -> str:
    """Build a readable, collision-resistant Redis key for a manager scope."""
    normalized_scope = manager_scope.strip().lower() or "default"
    scope_slug = re.sub(r"[^a-z0-9]+", "-", normalized_scope).strip("-")
    scope_digest = hashlib.sha256(normalized_scope.encode()).hexdigest()[:12]
    return f"{ACTIVE_SANDBOXES_ZSET_PREFIX}{scope_slug[:48]}-{scope_digest}"


class SandboxRepository(metaclass=SingletonMeta):
    """Repository for Sandbox and Execution persistence.

    This class handles all Redis operations for sandbox and execution data,
    providing a clean separation between persistence and business logic.
    """

    def __init__(self):
        """Initialize the repository."""
        self._config = get_config()
        self._active_sandboxes_zset = _build_active_sandboxes_zset(
            self._config.sandbox.manager_scope
        )
        self._redis_client: Optional[redis.Redis] = None
        self._async_redis_client: Optional[aioredis.Redis] = None
        logger.info(
            "[SandboxRepository] Using deployment-scoped active sandbox index: %s",
            self._active_sandboxes_zset,
        )

    @property
    def active_sandboxes_zset(self) -> str:
        """Return the active sandbox index owned by this deployment."""
        return self._active_sandboxes_zset

    def _mark_sandbox_active(self, sandbox_id: str, timestamp: float) -> None:
        """Move a sandbox into this deployment's active index.

        Removing the legacy membership prevents old executor-manager replicas
        from treating a sandbox created by a different deployment as their own
        during a rolling upgrade.
        """
        assert self.redis_client is not None
        self.redis_client.zrem(LEGACY_ACTIVE_SANDBOXES_ZSET, sandbox_id)
        self.redis_client.zadd(self._active_sandboxes_zset, {sandbox_id: timestamp})

    def _remove_sandbox_from_active_indexes(self, sandbox_id: str) -> None:
        """Remove a sandbox from scoped and legacy active indexes."""
        assert self.redis_client is not None
        self.redis_client.zrem(self._active_sandboxes_zset, sandbox_id)
        self.redis_client.zrem(LEGACY_ACTIVE_SANDBOXES_ZSET, sandbox_id)

    @property
    def redis_client(self) -> Optional[redis.Redis]:
        """Lazy-load Redis client."""
        if self._redis_client is None:
            self._redis_client = RedisClientFactory.get_sync_client()
        return self._redis_client

    async def _get_async_client(self) -> Optional[aioredis.Redis]:
        """Lazy-load async Redis client."""
        if self._async_redis_client is None:
            self._async_redis_client = await RedisClientFactory.get_async_client()
        return self._async_redis_client

    # =========================================================================
    # Sandbox Operations
    # =========================================================================

    def save_sandbox(
        self,
        sandbox: Sandbox,
        *,
        lease_owner: tuple[str, str] | None = None,
        reserve: bool = False,
        previous_runtime: Sandbox | None = None,
        require_definitive_result: bool = False,
    ) -> bool:
        """Save sandbox metadata to session Hash.

        Stores minimal sandbox info in the __sandbox__ field of the session Hash.

        Args:
            sandbox: Sandbox to save

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            if require_definitive_result:
                raise ExecutionStorageUnavailable("Sandbox storage is unavailable")
            logger.error("[SandboxRepository] Redis client not available")
            return False

        try:
            task_id = sandbox.metadata.get("task_id")
            if task_id is None:
                logger.error(
                    "[SandboxRepository] Cannot save sandbox: missing task_id in metadata"
                )
                return False

            sandbox_info = {
                "sandbox_id": sandbox.sandbox_id,
                "container_name": sandbox.container_name,
                "base_url": sandbox.base_url,
                "status": sandbox.status.value,
                "error_message": sandbox.error_message,
                "created_at": sandbox.created_at,
                "shell_type": sandbox.shell_type,
                "user_id": sandbox.user_id,
                "user_name": sandbox.user_name,
                "executor_namespace": sandbox.executor_namespace,
                "metadata": sandbox.metadata,
                "started_at": sandbox.started_at,
                "last_activity_at": sandbox.last_activity_at,
                "expires_at": sandbox.expires_at,
                "cleanup_archive": sandbox.cleanup_archive,
                "cleanup_container_removed": sandbox.cleanup_container_removed,
            }

            hash_key = f"{SESSION_HASH_PREFIX}{task_id}"
            data = json.dumps(sandbox_info)
            session_ttl = self._config.timeout.session_hash_ttl
            if sandbox.metadata.get(WORKSPACE_RESTORE_PENDING):
                session_ttl = self._restore_record_ttl()
            e2b_sandbox_id = sandbox.metadata.get("e2b_sandbox_id")
            if lease_owner is not None:
                lock_name, owner = lease_owner
                keys = [
                    hash_key,
                    f"{LOCK_KEY_PREFIX}{lock_name}",
                    self._active_sandboxes_zset,
                    LEGACY_ACTIVE_SANDBOXES_ZSET,
                ]
                if e2b_sandbox_id:
                    keys.append(f"{E2B_SANDBOX_ID_INDEX_PREFIX}{e2b_sandbox_id}")
                return bool(
                    self.redis_client.eval(
                        _SAVE_SANDBOX_WHILE_OWNED,
                        len(keys),
                        *keys,
                        owner,
                        SANDBOX_FIELD_NAME,
                        data,
                        session_ttl,
                        str(task_id),
                        sandbox.last_activity_at,
                        "reserve" if reserve else "update",
                        str(previous_runtime.created_at) if previous_runtime else "",
                        (
                            previous_runtime.container_name
                            if previous_runtime
                            else sandbox.container_name
                        ),
                    )
                )
            self.redis_client.hset(hash_key, SANDBOX_FIELD_NAME, data)
            # Use session_hash_ttl (longer than redis_ttl) to ensure GC can load data
            self.redis_client.expire(hash_key, session_ttl)

            # Claim ownership in this deployment's active sandbox index.
            self._mark_sandbox_active(str(task_id), time.time())

            # Save e2b_sandbox_id index for O(1) lookup
            if e2b_sandbox_id:
                self._save_e2b_index(e2b_sandbox_id, str(task_id))

            return True
        except redis.RedisError as exc:
            if require_definitive_result:
                raise ExecutionStorageUnavailable(
                    "Could not save sandbox metadata"
                ) from exc
            logger.error("[SandboxRepository] Failed to save sandbox: %s", exc)
            return False
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to save sandbox: {e}")
            return False

    def load_sandbox(
        self, sandbox_id: str, *, require_definitive_result: bool = False
    ) -> Optional[Sandbox]:
        """Load sandbox by sandbox_id from session Hash.

        Note: sandbox_id is actually the task_id (as string)

        Args:
            sandbox_id: Sandbox ID (which is task_id as string)
            require_definitive_result: Propagate lookup failures during cleanup.

        Returns:
            Sandbox if found, None otherwise
        """
        if self.redis_client is None:
            if require_definitive_result:
                raise RuntimeError("Sandbox storage is unavailable")
            return None

        try:
            task_id = int(sandbox_id)
            hash_key = f"{SESSION_HASH_PREFIX}{task_id}"
            sandbox_data_str = self.redis_client.hget(hash_key, SANDBOX_FIELD_NAME)
            if sandbox_data_str is None:
                return None

            sandbox_info = json.loads(sandbox_data_str)

            container_name = sandbox_info["container_name"]
            base_url = sandbox_info.get("base_url")

            # Determine status: use saved status if available, otherwise infer from base_url
            saved_status = sandbox_info.get("status")
            if saved_status:
                status = SandboxStatus(saved_status)
            elif base_url:
                status = SandboxStatus.RUNNING
            else:
                status = SandboxStatus.PENDING

            sandbox = Sandbox(
                sandbox_id=sandbox_id,
                container_name=container_name,
                shell_type=sandbox_info["shell_type"],
                status=status,
                user_id=sandbox_info["user_id"],
                user_name=sandbox_info["user_name"],
                base_url=base_url,
                executor_namespace=sandbox_info.get("executor_namespace"),
                created_at=sandbox_info["created_at"],
                started_at=sandbox_info.get("started_at"),
                last_activity_at=sandbox_info.get(
                    "last_activity_at", sandbox_info["created_at"]
                ),
                expires_at=sandbox_info.get("expires_at"),
                error_message=sandbox_info.get("error_message"),
                metadata=sandbox_info.get("metadata", {}),
                cleanup_archive=sandbox_info.get("cleanup_archive"),
                cleanup_container_removed=sandbox_info.get(
                    "cleanup_container_removed", False
                ),
            )

            return sandbox
        except Exception as e:
            if require_definitive_result:
                raise
            logger.error(
                f"[SandboxRepository] Failed to load sandbox: {e}", exc_info=True
            )
            return None

    async def load_sandbox_async(self, sandbox_id: str) -> Optional[Sandbox]:
        """Load sandbox by sandbox_id from session Hash (async version).

        Use this method in async contexts to avoid blocking the event loop.

        Note: sandbox_id is actually the task_id (as string)

        Args:
            sandbox_id: Sandbox ID (which is task_id as string)

        Returns:
            Sandbox if found, None otherwise
        """
        client = await self._get_async_client()
        if client is None:
            return None

        try:
            task_id = int(sandbox_id)
            hash_key = f"{SESSION_HASH_PREFIX}{task_id}"
            sandbox_data_str = await client.hget(hash_key, SANDBOX_FIELD_NAME)
            if sandbox_data_str is None:
                return None

            sandbox_info = json.loads(sandbox_data_str)

            container_name = sandbox_info["container_name"]
            base_url = sandbox_info.get("base_url")

            # Determine status: use saved status if available, otherwise infer from base_url
            saved_status = sandbox_info.get("status")
            if saved_status:
                status = SandboxStatus(saved_status)
            elif base_url:
                status = SandboxStatus.RUNNING
            else:
                status = SandboxStatus.PENDING

            sandbox = Sandbox(
                sandbox_id=sandbox_id,
                container_name=container_name,
                shell_type=sandbox_info["shell_type"],
                status=status,
                user_id=sandbox_info["user_id"],
                user_name=sandbox_info["user_name"],
                base_url=base_url,
                executor_namespace=sandbox_info.get("executor_namespace"),
                created_at=sandbox_info["created_at"],
                started_at=sandbox_info.get("started_at"),
                last_activity_at=sandbox_info.get(
                    "last_activity_at", sandbox_info["created_at"]
                ),
                expires_at=sandbox_info.get("expires_at"),
                error_message=sandbox_info.get("error_message"),
                metadata=sandbox_info.get("metadata", {}),
                cleanup_archive=sandbox_info.get("cleanup_archive"),
                cleanup_container_removed=sandbox_info.get(
                    "cleanup_container_removed", False
                ),
            )

            return sandbox
        except Exception as e:
            logger.error(
                f"[SandboxRepository] Failed to load sandbox async: {e}", exc_info=True
            )
            return None

    def delete_sandbox(
        self, sandbox_id: str, *, expected_container_id: str = ""
    ) -> bool:
        """Delete sandbox data from Redis after confirming runtime removal.

        Args:
            sandbox_id: Sandbox ID (task_id as string)
            expected_container_id: Immutable ID confirmed by runtime cleanup, if available

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            return False

        try:
            task_id = int(sandbox_id)
            hash_key = f"{SESSION_HASH_PREFIX}{task_id}"

            # Keep the session available for retry if lookup or revocation fails.
            record = self.redis_client.hget(hash_key, SANDBOX_FIELD_NAME)
            e2b_sandbox_id = None
            if record is not None:
                sandbox = json.loads(record)
                container_name = sandbox.get("container_name")
                if container_name and not self.delete_executor_binding(
                    task_id,
                    expected_executor_name=container_name,
                    expected_container_id=expected_container_id,
                    sandbox=True,
                ):
                    return False
                e2b_sandbox_id = (sandbox.get("metadata") or {}).get("e2b_sandbox_id")
            elif self.get_sandbox_activity_score(str(task_id)) is not None:
                # The scoped index still identifies this deployment's orphan.
                if not self.delete_executor_binding(task_id, sandbox=True):
                    return False

            # Until the session is deleted, E2B requests and GC must still find it.
            self.redis_client.delete(hash_key)
            if e2b_sandbox_id:
                self._delete_e2b_index(e2b_sandbox_id)
            self._remove_sandbox_from_active_indexes(str(task_id))

            logger.debug(
                f"[SandboxRepository] Cleaned Redis for sandbox: sandbox_id={sandbox_id}"
            )
            return True
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to delete sandbox: {e}")
            return False

    def delete_sandbox_if_current(
        self,
        sandbox_id: str,
        expected_runtime: Sandbox | None,
        *,
        lease_owner: tuple[str, str],
        require_definitive_result: bool = False,
    ) -> bool:
        """Remove runtime data while retaining any required workspace restore."""
        client = self.redis_client
        if client is None:
            if require_definitive_result:
                raise ExecutionStorageUnavailable("Sandbox storage is unavailable")
            return False

        task_id = str(int(sandbox_id))
        lock_name, owner = lease_owner
        lock_key = f"{LOCK_KEY_PREFIX}{lock_name}"
        hash_key = f"{SESSION_HASH_PREFIX}{task_id}"
        try:
            with client.pipeline() as pipe:
                pipe.watch(lock_key, hash_key)
                if pipe.get(lock_key) != owner:
                    return False
                raw = pipe.hget(hash_key, SANDBOX_FIELD_NAME)
                current = json.loads(raw) if raw is not None else {}
                if expected_runtime is None:
                    if raw is not None:
                        return False
                elif (
                    current.get("created_at") != expected_runtime.created_at
                    or current.get("container_name") != expected_runtime.container_name
                    or current.get("last_activity_at", current.get("created_at"))
                    != expected_runtime.last_activity_at
                    or current.get("status") != SandboxStatus.TERMINATING.value
                ):
                    return False
                pipe.multi()
                pipe.delete(hash_key)
                if (current.get("metadata") or {}).get(WORKSPACE_RESTORE_PENDING):
                    pending_restore = {
                        "container_name": current["container_name"],
                        "shell_type": current["shell_type"],
                        "user_id": current["user_id"],
                        "user_name": current["user_name"],
                        "created_at": current["created_at"],
                        "status": SandboxStatus.TERMINATED.value,
                        "cleanup_container_removed": True,
                        "metadata": {
                            "task_id": int(task_id),
                            WORKSPACE_RESTORE_PENDING: True,
                        },
                    }
                    pipe.hset(hash_key, SANDBOX_FIELD_NAME, json.dumps(pending_restore))
                    pipe.expire(hash_key, self._restore_record_ttl())
                pipe.zrem(self._active_sandboxes_zset, task_id)
                pipe.zrem(LEGACY_ACTIVE_SANDBOXES_ZSET, task_id)
                e2b_id = (current.get("metadata") or {}).get("e2b_sandbox_id")
                if e2b_id:
                    pipe.delete(f"{E2B_SANDBOX_ID_INDEX_PREFIX}{e2b_id}")
                pipe.execute()
                return True
        except redis.WatchError as exc:
            # redis-py also wraps a disconnected watched connection in WatchError.
            if require_definitive_result and isinstance(
                exc.__cause__ or exc.__context__,
                (redis.ConnectionError, redis.TimeoutError),
            ):
                raise ExecutionStorageUnavailable(
                    "Could not clear sandbox metadata"
                ) from exc
            return False
        except redis.RedisError as exc:
            if require_definitive_result:
                raise ExecutionStorageUnavailable(
                    "Could not clear sandbox metadata"
                ) from exc
            logger.error(
                "[SandboxRepository] Conditional sandbox deletion failed: %s", exc
            )
            return False
        except Exception as exc:
            logger.error(
                "[SandboxRepository] Conditional sandbox deletion failed: %s", exc
            )
            return False

    def _restore_record_ttl(self) -> int:
        return max(
            self._config.timeout.session_hash_ttl,
            self._config.timeout.workspace_archive_retention_seconds,
        )

    def get_active_sandbox_ids(
        self, *, require_definitive_result: bool = False
    ) -> List[str]:
        """Get all active sandbox IDs from ZSet.

        Returns:
            List of sandbox IDs (task_id strings)
        """
        if self.redis_client is None:
            if require_definitive_result:
                raise RuntimeError("Sandbox storage is unavailable")
            return []

        try:
            return self.redis_client.zrange(self._active_sandboxes_zset, 0, -1)
        except Exception as e:
            if require_definitive_result:
                raise
            logger.error(f"[SandboxRepository] Failed to get active sandboxes: {e}")
            return []

    async def get_active_sandbox_ids_async(self) -> List[str]:
        """Get all active sandbox IDs from ZSet (async version).

        Use this method in async contexts to avoid blocking the event loop.

        Returns:
            List of sandbox IDs (task_id strings)
        """
        client = await self._get_async_client()
        if client is None:
            return []

        try:
            return await client.zrange(self._active_sandboxes_zset, 0, -1)
        except Exception as e:
            logger.error(
                f"[SandboxRepository] Failed to get active sandboxes async: {e}"
            )
            return []

    def get_expired_sandbox_ids(self, max_age_seconds: int) -> List[str]:
        """Get sandbox IDs that have been inactive for longer than max_age.

        Uses ZRANGEBYSCORE to efficiently find sandboxes whose last_activity_timestamp
        is older than the cutoff time.

        Args:
            max_age_seconds: Maximum age in seconds (e.g., 86400 for 24 hours)

        Returns:
            List of expired sandbox IDs
        """
        if self.redis_client is None:
            return []

        try:
            cutoff_timestamp = time.time() - max_age_seconds
            return self.redis_client.zrangebyscore(
                self._active_sandboxes_zset,
                min=0,
                max=cutoff_timestamp,
            )
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to get expired sandboxes: {e}")
            return []

    def get_sandbox_activity_score(self, sandbox_id: str) -> Optional[float]:
        """Read the same activity index that selects expiry candidates."""
        if self.redis_client is None:
            raise RuntimeError("Sandbox storage is unavailable")
        return self.redis_client.zscore(self._active_sandboxes_zset, sandbox_id)

    def remove_from_active_set(self, sandbox_id: str) -> bool:
        """Remove a sandbox from the active sandboxes ZSet.

        Args:
            sandbox_id: Sandbox ID to remove

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            return False

        try:
            self._remove_sandbox_from_active_indexes(sandbox_id)
            return True
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to remove from active set: {e}")
            return False

    def extend_session_hash_ttl(self, sandbox: Sandbox, ttl_seconds: int) -> bool:
        """Extend only the same runtime's session hash TTL across GC retries.

        A sandbox whose archive is failing is retained until the force-delete
        threshold, which is longer than the default session hash TTL. Without
        this extension the hash expires first and GC loses the container name.
        """
        if self.redis_client is None:
            return False

        try:
            return bool(
                self.redis_client.eval(
                    _EXTEND_CURRENT_SESSION_TTL,
                    1,
                    f"{SESSION_HASH_PREFIX}{sandbox.sandbox_id}",
                    SANDBOX_FIELD_NAME,
                    sandbox.created_at,
                    sandbox.container_name,
                    ttl_seconds,
                )
            )
        except Exception as e:
            logger.warning(
                "[SandboxRepository] Failed to extend session hash TTL for %s: %s",
                sandbox.sandbox_id,
                e,
            )
            return False

    def update_activity_timestamp(self, sandbox_id: str) -> bool:
        """Update the last activity timestamp for a sandbox.

        Args:
            sandbox_id: Sandbox ID

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            return False

        try:
            self._mark_sandbox_active(sandbox_id, time.time())
            return True
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to update activity: {e}")
            return False

    # =========================================================================
    # Execution Operations
    # =========================================================================

    def save_execution(
        self,
        execution: Execution,
        update_activity: bool = False,
        *,
        expected_runtime: Sandbox | None = None,
        lease_owner: tuple[str, str] | None = None,
        raise_on_storage_error: bool = False,
        expected_status: ExecutionStatus | None = None,
    ) -> bool:
        """Save execution to session Hash with field {subtask_id}.

        Args:
            execution: Execution to save
            update_activity: If True, update the ZSet timestamp (only for new executions)
            expected_runtime: Require this runtime for asynchronous status updates

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            if raise_on_storage_error:
                raise ExecutionStorageUnavailable("Redis client is unavailable")
            logger.error(
                "[SandboxRepository] Redis client not available for save_execution"
            )
            return False

        try:
            task_id = execution.metadata.get("task_id", 0)
            subtask_id = execution.metadata.get("subtask_id", 0)

            hash_key = f"{SESSION_HASH_PREFIX}{task_id}"
            field = str(subtask_id)
            data = json.dumps(execution.to_dict())

            logger.info(
                f"[SandboxRepository] Saving execution: hash_key={hash_key}, "
                f"field={field}, execution_id={execution.execution_id}"
            )

            ttl = self._config.timeout.session_hash_ttl
            if expected_runtime is None:
                self.redis_client.hset(hash_key, field, data)
                self.redis_client.expire(hash_key, ttl)
            else:
                keys = [hash_key]
                owner = ""
                if lease_owner is not None:
                    lock_name, owner = lease_owner
                    keys.append(f"{LOCK_KEY_PREFIX}{lock_name}")
                if not self.redis_client.eval(
                    _SAVE_EXECUTION_FOR_RUNTIME,
                    len(keys),
                    *keys,
                    SANDBOX_FIELD_NAME,
                    str(expected_runtime.created_at),
                    expected_runtime.container_name,
                    field,
                    data,
                    ttl,
                    owner,
                    expected_status.value if expected_status is not None else "",
                ):
                    return False

            # Only update ZSet timestamp for new executions (not status updates)
            # This ensures GC only considers "last new task time" for expiration
            if update_activity:
                self._mark_sandbox_active(str(task_id), time.time())

            logger.info(
                f"[SandboxRepository] Execution saved successfully: task_id={task_id}, subtask_id={subtask_id}"
            )
            return True
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to save execution: {e}")
            if raise_on_storage_error:
                raise ExecutionStorageUnavailable("Could not save execution") from e
            return False

    def load_execution(self, task_id: int, subtask_id: int) -> Optional[Execution]:
        """Load execution from session Hash by task_id and subtask_id.

        Args:
            task_id: Task ID
            subtask_id: Subtask ID

        Returns:
            Execution if found, None otherwise
        """
        if self.redis_client is None:
            logger.error(
                "[SandboxRepository] Redis client not available for load_execution"
            )
            return None

        try:
            hash_key = f"{SESSION_HASH_PREFIX}{task_id}"
            field = str(subtask_id)

            logger.info(
                f"[SandboxRepository] Loading execution: hash_key={hash_key}, field={field}"
            )

            data = self.redis_client.hget(hash_key, field)
            if data is None:
                # Debug: list all fields in hash
                all_fields = self.redis_client.hkeys(hash_key)
                logger.warning(
                    f"[SandboxRepository] Execution not found. Hash {hash_key} has fields: {all_fields}"
                )
                return None

            exec_dict = json.loads(data)
            logger.info(
                f"[SandboxRepository] Execution loaded successfully: execution_id={exec_dict.get('execution_id')}"
            )
            return self._dict_to_execution(exec_dict)
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to load execution: {e}")
            return None

    def list_executions(self, sandbox_id: str) -> Tuple[List[Execution], Optional[str]]:
        """List all executions in a sandbox.

        Args:
            sandbox_id: Sandbox ID (task_id as string)

        Returns:
            Tuple of (list of Executions, error_message or None)
        """
        if self.redis_client is None:
            return [], "Redis client not initialized"

        try:
            task_id = int(sandbox_id)
            hash_key = f"{SESSION_HASH_PREFIX}{task_id}"

            all_fields = self.redis_client.hgetall(hash_key)
            if not all_fields:
                return [], f"Sandbox {sandbox_id} not found"

            with suppress(ValueError):
                record = json.loads(all_fields.get(SANDBOX_FIELD_NAME) or "{}")
                if isinstance(record, dict) and Sandbox.is_restore_only_state(
                    record.get("status"),
                    bool(record.get("cleanup_container_removed")),
                    record.get("metadata") or {},
                ):
                    return [], f"Sandbox {sandbox_id} not found"

            executions = []
            for field, data_str in all_fields.items():
                if field == SANDBOX_FIELD_NAME:
                    continue

                try:
                    exec_dict = json.loads(data_str)
                    executions.append(self._dict_to_execution(exec_dict))
                except Exception as e:
                    logger.debug(
                        f"[SandboxRepository] Failed to parse execution field {field}: {e}"
                    )
                    continue

            return executions, None
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to list executions: {e}")
            return [], str(e)

    def _dict_to_execution(self, data: Dict[str, Any]) -> Execution:
        """Convert dictionary to Execution object.

        Args:
            data: Dictionary representation

        Returns:
            Execution object
        """
        return Execution(
            execution_id=data["execution_id"],
            sandbox_id=data["sandbox_id"],
            prompt=data["prompt"],
            status=ExecutionStatus(data["status"]),
            result=data.get("result"),
            error_message=data.get("error_message"),
            created_at=data["created_at"],
            started_at=data.get("started_at"),
            completed_at=data.get("completed_at"),
            progress=data.get("progress", 0),
            metadata=data.get("metadata", {}),
        )

    # =========================================================================
    # Executor Binding Operations
    # =========================================================================

    @staticmethod
    def _executor_binding_key(task_id: int, sandbox: bool) -> str:
        prefix = "sandbox_executor" if sandbox else "task_executor"
        return f"{prefix}:{task_id}"

    @staticmethod
    def _docker_callback_owner(
        executor_name: str, token: str, container_id: str
    ) -> str:
        return json.dumps(
            {
                "executor_name": executor_name,
                "container_id": container_id,
                "callback_token_digest": hashlib.sha256(token.encode()).hexdigest(),
            }
        )

    def save_executor_binding(
        self,
        task_id: int,
        executor_name: str,
        ttl: Optional[int] = None,
        *,
        sandbox: bool = False,
        require_pending_sandbox: bool = False,
        **extra_fields,
    ) -> bool:
        """Save executor binding for task continuity.

        Args:
            task_id: Task ID
            executor_name: Executor container name
            ttl: TTL in seconds (defaults to config value)
            sandbox: Store the binding in the sandbox scope.
            **extra_fields: Additional fields to store

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            return False

        try:
            binding_key = self._executor_binding_key(task_id, sandbox)
            binding_value = {
                "executor_name": executor_name,
                "task_id": task_id,
                "created_at": time.time(),
                **extra_fields,  # Merge any additional fields
            }

            if ttl is None:
                ttl = self._config.executor.executor_binding_ttl

            token = extra_fields.get("callback_token")
            container_id = extra_fields.get("container_id")
            owner_key = f"{binding_key}:owner"
            with self.redis_client.pipeline() as pipe:
                if require_pending_sandbox:
                    session_key = f"{SESSION_HASH_PREFIX}{task_id}"
                    pipe.watch(session_key, binding_key)
                    current = json.loads(
                        pipe.hget(session_key, SANDBOX_FIELD_NAME) or "{}"
                    )
                    if (
                        current.get("container_name") != executor_name
                        or current.get("status") != SandboxStatus.PENDING.value
                    ):
                        return False
                    pipe.multi()
                pipe.setex(binding_key, ttl, json.dumps(binding_value))
                if token and container_id:
                    pipe.set(
                        owner_key,
                        self._docker_callback_owner(executor_name, token, container_id),
                    )
                else:
                    pipe.delete(owner_key)
                pipe.execute()
            logger.info(
                f"[SandboxRepository] Stored executor binding: "
                f"task_id={task_id} -> executor={executor_name}, "
                f"extra={list(extra_fields.keys())}, ttl={ttl}s"
            )
            return True
        except Exception as e:
            logger.error("Failed to save executor binding: %s", type(e).__name__)
            return False

    def load_executor_binding(self, task_id: int) -> Optional[str]:
        """Load executor binding for task continuity.

        Args:
            task_id: Task ID

        Returns:
            Executor name if found, None otherwise
        """
        binding = self.load_executor_binding_full(task_id)
        return binding.get("executor_name") if binding else None

    async def renew_docker_callback_bindings(
        self, bindings: list[tuple[int, str, str, str, bool]]
    ) -> None:
        """Refresh a batch of leases without replacing a different owner."""
        client = await self._get_async_client()
        if client is None:
            return

        try:
            async with client.pipeline(transaction=False) as pipe:
                ttl = self._config.executor.executor_binding_ttl
                for task_id, name, token, container_id, sandbox in bindings:
                    binding = {
                        "executor_name": name,
                        "task_id": task_id,
                        "created_at": time.time(),
                        "callback_token": token,
                        "container_id": container_id,
                    }
                    key = self._executor_binding_key(task_id, sandbox)
                    pipe.eval(
                        RENEW_DOCKER_BINDING,
                        2,
                        key,
                        f"{key}:owner",
                        ttl,
                        json.dumps(binding),
                        name,
                        token,
                        container_id,
                        self._docker_callback_owner(name, token, container_id),
                    )
                results = await pipe.execute(raise_on_error=False)
            failures = sum(isinstance(result, redis.RedisError) for result in results)
            if failures:
                logger.warning("Redis rejected %s Docker callback renewals", failures)
        except (redis.RedisError, ValueError) as error:
            logger.warning(
                "Could not renew Docker callback bindings: %s",
                type(error).__name__,
            )

    async def load_callback_auth_tokens(
        self, task_id: int, executor_name: str | None
    ) -> tuple[str | None, ...]:
        """Read active credentials for the regular and eligible sandbox scopes."""
        client = await self._get_async_client()
        if client is None:
            raise redis.RedisError("Executor callback binding storage is unavailable")
        keys = [self._executor_binding_key(task_id, False)]
        if executor_name:
            keys.append(self._executor_binding_key(task_id, True))
        tokens = []
        for position, value in enumerate(await client.mget(keys)):
            binding = json.loads(value) if value else None
            token = None
            if isinstance(binding, dict) and not binding.get("revoked"):
                if position == 0 or binding.get("executor_name") == executor_name:
                    token = binding.get("callback_token")
            tokens.append(token if isinstance(token, str) else None)
        return tuple(tokens)

    def load_executor_callback_token(
        self,
        task_id: int,
        *,
        expected_executor_name: Optional[str] = None,
        sandbox: bool = False,
    ) -> Optional[str]:
        """Load the callback credential issued for one task runtime.

        Args:
            task_id: Task ID
            expected_executor_name: Restrict lookup to the runtime being reused.
            sandbox: Read the isolated sandbox lease for the task.

        Returns:
            Callback credential if found, None otherwise
        """
        binding = self.load_executor_binding_full(task_id, sandbox=sandbox)
        if not binding or (
            expected_executor_name is not None
            and binding.get("executor_name") != expected_executor_name
        ):
            return None
        return binding.get("callback_token")

    def load_executor_binding_full(
        self,
        task_id: int,
        *,
        sandbox: bool = False,
        include_expired_owner: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """Load full executor binding info for task continuity.

        Args:
            task_id: Task ID
            sandbox: Read the isolated sandbox binding for the task.
            include_expired_owner: Require a definitive result for runtime cleanup.

        Returns:
            Binding dict with executor_name, sandbox_claim_name, etc. if found
        """
        if self.redis_client is None:
            if include_expired_owner:
                raise redis.RedisError("Executor binding storage is unavailable")
            return None

        try:
            binding_key = self._executor_binding_key(task_id, sandbox)
            binding_json = self.redis_client.get(binding_key)
            if not binding_json and include_expired_owner:
                binding_json = self.redis_client.get(f"{binding_key}:owner")

            if not binding_json:
                return None
            binding = json.loads(binding_json)
            return None if binding.get("revoked") else binding
        except Exception as e:
            if include_expired_owner:
                raise
            logger.warning(f"[SandboxRepository] Failed to load executor binding: {e}")
            return None

    def delete_executor_binding(
        self,
        task_id: int,
        *,
        expected_executor_name: str = "",
        expected_callback_token: str = "",
        expected_container_id: str = "",
        expect_missing: bool = False,
        sandbox: bool = False,
    ) -> bool:
        """Delete a task-to-executor binding after runtime cleanup."""
        return (
            self.revoke_executor_binding(
                task_id,
                expected_executor_name=expected_executor_name,
                expected_callback_token=expected_callback_token,
                expected_container_id=expected_container_id,
                expect_missing=expect_missing,
                sandbox=sandbox,
            )
            is True
        )

    def revoke_executor_binding(
        self,
        task_id: int,
        *,
        expected_executor_name: str = "",
        expected_callback_token: str = "",
        expected_container_id: str = "",
        expect_missing: bool = False,
        sandbox: bool = False,
        lease_owner: tuple[str, str] | None = None,
    ) -> Optional[bool]:
        """Return True for revoked, False for a different owner, or None on storage failure."""
        if self.redis_client is None:
            return None

        try:
            binding_key = self._executor_binding_key(task_id, sandbox)
            keys = [binding_key, f"{binding_key}:owner"]
            lease_token = ""
            if lease_owner is not None:
                lock_name, lease_token = lease_owner
                keys.append(f"{LOCK_KEY_PREFIX}{lock_name}")
            # An inventory pass may have inspected the container before deletion.
            # Retain no credential and prevent that pass from restoring the lease.
            revoked = self.redis_client.eval(
                REVOKE_BINDING,
                len(keys),
                *keys,
                max(300, self._config.executor.executor_binding_ttl),
                expected_executor_name,
                expected_callback_token,
                expected_container_id,
                "1" if expect_missing else "0",
                hashlib.sha256(expected_callback_token.encode()).hexdigest(),
                lease_token,
            )
            if not revoked:
                return False
            logger.info(
                "[SandboxRepository] Revoked executor binding: task_id=%s",
                task_id,
            )
            return True
        except Exception as e:
            logger.warning(
                "[SandboxRepository] Failed to delete executor binding for task %s: %s",
                task_id,
                type(e).__name__,
            )
            return None

    # =========================================================================
    # E2B Sandbox ID Index Operations
    # =========================================================================

    def _save_e2b_index(self, e2b_sandbox_id: str, sandbox_id: str) -> bool:
        """Save e2b_sandbox_id -> sandbox_id index for O(1) lookup.

        Args:
            e2b_sandbox_id: E2B format sandbox UUID
            sandbox_id: Internal sandbox ID (task_id as string)

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            return False

        try:
            index_key = f"{E2B_SANDBOX_ID_INDEX_PREFIX}{e2b_sandbox_id}"
            # Use session_hash_ttl to keep index alive as long as the session
            self.redis_client.setex(
                index_key, self._config.timeout.session_hash_ttl, sandbox_id
            )
            logger.debug(
                f"[SandboxRepository] Saved e2b index: {e2b_sandbox_id} -> {sandbox_id}"
            )
            return True
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to save e2b index: {e}")
            return False

    def _delete_e2b_index(self, e2b_sandbox_id: str) -> bool:
        """Delete e2b_sandbox_id index.

        Args:
            e2b_sandbox_id: E2B format sandbox UUID

        Returns:
            True if successful, False otherwise
        """
        if self.redis_client is None:
            return False

        try:
            index_key = f"{E2B_SANDBOX_ID_INDEX_PREFIX}{e2b_sandbox_id}"
            self.redis_client.delete(index_key)
            logger.debug(f"[SandboxRepository] Deleted e2b index: {e2b_sandbox_id}")
            return True
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to delete e2b index: {e}")
            return False

    def lookup_sandbox_id_by_e2b_id(self, e2b_sandbox_id: str) -> Optional[str]:
        """Lookup sandbox_id by e2b_sandbox_id using index (O(1) lookup).

        Args:
            e2b_sandbox_id: E2B format sandbox UUID

        Returns:
            sandbox_id if found, None otherwise
        """
        if self.redis_client is None:
            return None

        try:
            index_key = f"{E2B_SANDBOX_ID_INDEX_PREFIX}{e2b_sandbox_id}"
            sandbox_id = self.redis_client.get(index_key)
            if sandbox_id:
                logger.debug(
                    f"[SandboxRepository] E2B index lookup hit: {e2b_sandbox_id} -> {sandbox_id}"
                )
                return sandbox_id
            return None
        except Exception as e:
            logger.error(f"[SandboxRepository] Failed to lookup e2b index: {e}")
            return None


def get_sandbox_repository() -> SandboxRepository:
    """Get the SandboxRepository singleton instance.

    Returns:
        SandboxRepository instance
    """
    return SandboxRepository()
