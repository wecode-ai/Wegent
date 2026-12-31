# SPDX-FileCopyrightText: 2025 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""SandboxManager service for E2B-like sandbox lifecycle management.

This service handles:
- Sandbox creation and termination
- Execution management within sandboxes
- Health monitoring and garbage collection
- Redis-based state persistence
"""

import asyncio
import os
import re
import subprocess
import time
import uuid
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from enum import Enum, auto
from typing import (
    TYPE_CHECKING,
    Any,
    AsyncIterator,
    Awaitable,
    Callable,
    Dict,
    List,
    Optional,
    Tuple,
    TypeVar,
)

import httpx
from redis.exceptions import RedisError

from executor_manager.common.config import get_config
from executor_manager.common.distributed_lock import (
    DistributedLock,
    DistributedLockUnavailableError,
)
from executor_manager.common.singleton import SingletonMeta
from executor_manager.config.config import (
    EXECUTOR_DISPATCHER_MODE,
    INTERNAL_SERVICE_TOKEN,
    TASK_API_DOMAIN,
)
from executor_manager.executors.dispatcher import ExecutorDispatcher
from executor_manager.executors.docker.executor import DockerExecutor
from executor_manager.models.sandbox import (
    WORKSPACE_RESTORE_PENDING,
    Execution,
    ExecutionStatus,
    Sandbox,
    SandboxStatus,
)
from executor_manager.services.heartbeat_manager import get_heartbeat_manager
from executor_manager.services.sandbox.execution_runner import get_execution_runner
from executor_manager.services.sandbox.health_checker import (
    get_container_health_checker,
)
from executor_manager.services.sandbox.repository import (
    ExecutionStorageUnavailable,
    get_sandbox_repository,
)
from executor_manager.services.sandbox.runtime_binding import get_sandbox_runtime_binder
from executor_manager.services.sandbox.skill_sync import (
    ResolvedTaskSkills,
    SandboxSkillSyncError,
    SandboxSkillSynchronizer,
    required_skill_names,
)
from executor_manager.utils.executor_name import generate_executor_name
from shared.logger import setup_logger
from shared.telemetry.decorators import trace_async

if TYPE_CHECKING:
    from executor_manager.services.sandbox.scheduler import SandboxScheduler

logger = setup_logger(__name__)

# Container ready wait configuration from environment variables
SANDBOX_READY_MAX_RETRIES = int(os.getenv("SANDBOX_READY_MAX_RETRIES", "180"))
SANDBOX_READY_INTERVAL = float(os.getenv("SANDBOX_READY_INTERVAL", "1"))
SANDBOX_TASK_LOCK_TTL = int(os.getenv("SANDBOX_TASK_LOCK_TTL", "60"))
SANDBOX_GC_LOCK_TTL = 300
_ABSENT_DOCKER_CONTAINER_ID = "absent_docker_container_id"
# Keep the persisted key used by existing in-progress Docker cleanups.
_ARCHIVED_DOCKER_CONTAINER_ID = "archived_docker_container_id"
SANDBOX_TASK_LOCK_WAIT_TIMEOUT = float(
    os.getenv("SANDBOX_TASK_LOCK_WAIT_TIMEOUT", "80")
)
SANDBOX_TASK_LOCK_RETRY_INTERVAL = float(
    os.getenv("SANDBOX_TASK_LOCK_RETRY_INTERVAL", "0.2")
)
EXECUTION_ADMISSION_TIMEOUT_SECONDS = 60


@dataclass
class _TaskLifecycleLease:
    """Owner-scoped distributed lease for one task's sandbox lifecycle."""

    lock_name: str
    owner_token: str
    lost: asyncio.Event = field(default_factory=asyncio.Event)
    renew_task: Optional[asyncio.Task[None]] = None
    storage_unavailable: bool = False


class _SandboxArchiveOutcome(Enum):
    ARCHIVED = auto()
    EMPTY = auto()
    DISABLED = auto()
    FAILED = auto()


@dataclass(frozen=True)
class _AbsentDockerRuntime:
    container_id: str | None


@dataclass(frozen=True)
class _VerifiedDockerRuntime:
    container_name: str
    container_id: str


class SandboxLifecycleUnavailable(str):
    """A retryable sandbox coordination failure returned to API callers."""


class SandboxRuntimeNotFound(str):
    """The runtime selected by the caller is no longer present."""


class SandboxWorkspaceWriteUnavailable(RuntimeError):
    """The selected runtime cannot safely accept a proxied workspace write."""


class SandboxExecutionStorageError(RuntimeError):
    """A sandbox execution could not be saved."""


class SandboxTerminationError(RuntimeError):
    """Sandbox termination could not be completed."""


SANDBOX_LIFECYCLE_LOCK_LOST = SandboxLifecycleUnavailable(
    "Lost the distributed sandbox lifecycle lock; retry the request"
)

_LifecycleResult = TypeVar("_LifecycleResult")


class SandboxManager(metaclass=SingletonMeta):
    """Manager for sandbox lifecycle and execution management.

    This class implements the E2B-like protocol for managing isolated
    execution environments (sandboxes) running in Docker containers.

    Features:
    - Create/terminate sandboxes
    - Execute tasks within sandboxes
    - Health monitoring and automatic cleanup
    - Redis-based state persistence via SandboxRepository
    """

    def __init__(self):
        """Initialize the SandboxManager."""
        self._config = get_config()
        self._repository = get_sandbox_repository()
        self._health_checker = get_container_health_checker()
        self._execution_runner = get_execution_runner()
        self._skill_synchronizer = SandboxSkillSynchronizer()
        self._runtime_binder = get_sandbox_runtime_binder()
        self._lifecycle_lock = DistributedLock()
        self._scheduler: Optional["SandboxScheduler"] = None
        self._shutting_down = False
        self._create_locks: Dict[str, asyncio.Lock] = {}
        self._restoring_tasks: set[str] = set()

    # =========================================================================
    # Sandbox Lifecycle
    # =========================================================================

    async def create_sandbox(
        self,
        shell_type: str,
        user_id: int,
        user_name: str,
        timeout: Optional[int] = None,
        workspace_ref: Optional[str] = None,
        bot_config: Optional[Dict[str, Any]] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> Tuple[Optional[Sandbox], Optional[str]]:
        """Create a new sandbox.

        Args:
            shell_type: Execution environment type (ClaudeCode, Agno)
            user_id: User ID
            user_name: Username
            timeout: Sandbox timeout in seconds (defaults to config)
            workspace_ref: Optional workspace reference
            bot_config: Optional bot configuration
            metadata: Optional additional metadata

        Returns:
            Tuple of (Sandbox, error_message or None)
        """
        if timeout is None:
            timeout = self._config.timeout.sandbox_default

        logger.info(
            f"[SandboxManager] Creating sandbox: shell_type={shell_type}, "
            f"user={user_name}, timeout={timeout}s"
        )

        # Check if sandbox already exists for this task
        sandbox_metadata = dict(metadata or {})
        task_id = sandbox_metadata.get("task_id")

        if task_id is not None:
            try:
                task_id = int(str(task_id))
            except ValueError:
                return None, "Invalid sandbox task ID"
            sandbox_metadata["task_id"] = task_id
            task_key = str(task_id)
            task_lock = self._create_locks.setdefault(task_key, asyncio.Lock())
            if not await self._acquire_local_activation(task_key, task_lock):
                return None, self._restore_in_progress_error(task_key)
            try:
                lease, lock_error = await self._acquire_task_lifecycle_lease(
                    task_key, activation=True
                )
                if lease is None:
                    return (
                        await self._repository.load_sandbox_async(task_key),
                        lock_error,
                    )
                try:
                    creation = asyncio.create_task(
                        self._create_sandbox_locked(
                            shell_type=shell_type,
                            user_id=user_id,
                            user_name=user_name,
                            timeout=timeout,
                            workspace_ref=workspace_ref,
                            bot_config=bot_config,
                            metadata=sandbox_metadata,
                            lease=lease,
                        )
                    )
                    try:
                        result = await self._await_lifecycle_operation(creation)
                    except asyncio.CancelledError:
                        # Docker startup can outlive the request. Keep its lease
                        # until the sandbox session records the outcome.
                        while not creation.done():
                            with suppress(asyncio.CancelledError):
                                await asyncio.shield(creation)
                        raise
                    if lease.lost.is_set():
                        return (
                            result[0],
                            SandboxLifecycleUnavailable(
                                "Lost the distributed sandbox lifecycle lock; retry the request"
                            ),
                        )
                    return result
                finally:
                    await self._release_task_lifecycle_lease(lease)
            finally:
                self._restoring_tasks.discard(task_key)
                task_lock.release()

        return await self._create_sandbox_locked(
            shell_type=shell_type,
            user_id=user_id,
            user_name=user_name,
            timeout=timeout,
            workspace_ref=workspace_ref,
            bot_config=bot_config,
            metadata=sandbox_metadata,
        )

    async def _acquire_local_activation(
        self, task_key: str, task_lock: asyncio.Lock
    ) -> bool:
        """Wait in order unless an earlier activation is restoring the workspace."""
        if task_key in self._restoring_tasks:
            return False

        waiter = asyncio.create_task(task_lock.acquire())
        acquired = False
        try:
            while not waiter.done():
                if task_key in self._restoring_tasks:
                    return False
                await asyncio.wait((waiter,), timeout=1)
            acquired = waiter.result()
            return acquired
        finally:
            if not acquired and not waiter.cancel() and not waiter.cancelled():
                # Cancellation can arrive after the waiter acquired the lock.
                if waiter.result():
                    task_lock.release()

    async def _sandbox_restore_in_progress(self, task_key: str) -> Sandbox | None:
        sandbox = await self._repository.load_sandbox_async(task_key)
        if (
            sandbox
            and sandbox.status is SandboxStatus.PENDING
            and sandbox.metadata.get(WORKSPACE_RESTORE_PENDING)
        ):
            return sandbox
        return None

    @staticmethod
    def _restore_in_progress_error(task_key: str) -> SandboxLifecycleUnavailable:
        return SandboxLifecycleUnavailable(
            f"Sandbox workspace restore is in progress for task {task_key}; retry the request"
        )

    async def _acquire_task_lifecycle_lease(
        self,
        task_key: str,
        *,
        activation: bool = False,
        previous_owner: str | None = None,
    ) -> Tuple[Optional[_TaskLifecycleLease], Optional[str]]:
        """Acquire the cross-replica lifecycle lease for a task."""
        lock_name = self._task_lifecycle_lock_name(task_key)
        deadline = time.monotonic() + SANDBOX_TASK_LOCK_WAIT_TIMEOUT
        next_restore_check = 0.0
        while True:
            try:
                owner_token = await self._acquire_lifecycle_owner(
                    lock_name, previous_owner=previous_owner
                )
                if previous_owner is not None and not owner_token:
                    # A delayed cleanup must never acquire a later turn's lock.
                    return None, SandboxLifecycleUnavailable(
                        "Sandbox cleanup lease is no longer current"
                    )
            except DistributedLockUnavailableError as exc:
                logger.error(
                    "[SandboxManager] Distributed task lock unavailable "
                    "task_id=%s error=%s",
                    task_key,
                    exc,
                )
                return None, SandboxLifecycleUnavailable(
                    "Sandbox lifecycle coordination is unavailable"
                )

            if owner_token:
                lease = _TaskLifecycleLease(
                    lock_name=lock_name,
                    owner_token=owner_token,
                )
                lease.renew_task = asyncio.create_task(
                    self._renew_task_lifecycle_lease(lease)
                )
                return lease, None

            now = time.monotonic()
            if activation and now >= next_restore_check:
                if await self._sandbox_restore_in_progress(task_key) is not None:
                    return None, self._restore_in_progress_error(task_key)
                next_restore_check = now + 1
            remaining = deadline - now
            if remaining <= 0:
                return (
                    None,
                    SandboxLifecycleUnavailable(
                        f"Timed out waiting for sandbox lifecycle lock for task {task_key}"
                    ),
                )
            await asyncio.sleep(min(SANDBOX_TASK_LOCK_RETRY_INTERVAL, remaining))

    async def _try_acquire_task_lifecycle_lease(
        self, task_key: str, *, require_definitive_result: bool = False
    ) -> Optional[_TaskLifecycleLease]:
        """Acquire a lifecycle lease without waiting for another owner."""
        lock_name = self._task_lifecycle_lock_name(task_key)
        try:
            owner_token = await self._acquire_lifecycle_owner(lock_name)
        except DistributedLockUnavailableError as exc:
            if require_definitive_result:
                raise
            logger.error(
                "[SandboxManager] Lifecycle lock unavailable task_id=%s error=%s",
                task_key,
                exc,
            )
            return None
        if not owner_token:
            return None

        lease = _TaskLifecycleLease(lock_name=lock_name, owner_token=owner_token)
        lease.renew_task = asyncio.create_task(self._renew_task_lifecycle_lease(lease))
        return lease

    @staticmethod
    def _task_lifecycle_lock_name(task_key: str, prefix: str = "task-lifecycle") -> str:
        """Use the same numeric task identity as the sandbox session hash."""
        try:
            task_key = str(int(task_key))
        except ValueError:
            pass
        return f"{prefix}:{task_key}"

    async def _acquire_lifecycle_owner(
        self,
        lock_name: str,
        ttl_seconds: int = SANDBOX_TASK_LOCK_TTL,
        *,
        previous_owner: str | None = None,
    ) -> str | None:
        operation = (
            asyncio.to_thread(
                self._lifecycle_lock.acquire_owned, lock_name, ttl_seconds
            )
            if previous_owner is None
            else asyncio.to_thread(
                self._lifecycle_lock.transfer_owned,
                lock_name,
                previous_owner,
                ttl_seconds,
            )
        )
        worker = asyncio.create_task(operation)
        try:
            return await asyncio.shield(worker)
        except asyncio.CancelledError:
            try:
                while not worker.done():
                    with suppress(asyncio.CancelledError):
                        await asyncio.shield(worker)
                owner = worker.result()
                if owner is not None:
                    await self._await_sandbox_deletion(
                        lambda: self._lifecycle_lock.release_owned(lock_name, owner)
                    )
            except DistributedLockUnavailableError:
                logger.exception("Could not clean up cancelled lifecycle acquisition")
            raise

    async def _renew_task_lifecycle_lease(
        self, lease: _TaskLifecycleLease, ttl_seconds: int = SANDBOX_TASK_LOCK_TTL
    ) -> None:
        """Renew a lifecycle lease until its owner finishes the operation."""
        renew_interval = max(1.0, ttl_seconds / 3)
        while True:
            await asyncio.sleep(renew_interval)
            try:
                renewed = await asyncio.to_thread(
                    self._lifecycle_lock.renew_owned,
                    lease.lock_name,
                    lease.owner_token,
                    ttl_seconds,
                )
            except DistributedLockUnavailableError as exc:
                logger.error(
                    "[SandboxManager] Failed to renew lifecycle lock "
                    "lock=%s error=%s",
                    lease.lock_name,
                    exc,
                )
                lease.storage_unavailable = True
                lease.lost.set()
                return
            if not renewed:
                logger.error(
                    "[SandboxManager] Lost lifecycle lock lock=%s",
                    lease.lock_name,
                )
                lease.lost.set()
                return

    async def _release_task_lifecycle_lease(self, lease: _TaskLifecycleLease) -> None:
        """Stop lease renewal and release only the caller-owned Redis lock."""
        if lease.renew_task is not None:
            lease.renew_task.cancel()
            with suppress(asyncio.CancelledError):
                await lease.renew_task
        try:
            await self._await_sandbox_deletion(
                lambda: self._lifecycle_lock.release_owned(
                    lease.lock_name, lease.owner_token
                )
            )
        except DistributedLockUnavailableError as exc:
            logger.error(
                "[SandboxManager] Failed to release lifecycle lock lock=%s error=%s",
                lease.lock_name,
                exc,
            )

    async def _create_sandbox_locked(
        self,
        shell_type: str,
        user_id: int,
        user_name: str,
        timeout: int,
        workspace_ref: Optional[str],
        bot_config: Optional[Dict[str, Any]],
        metadata: Dict[str, Any],
        lease: _TaskLifecycleLease | None = None,
    ) -> Tuple[Sandbox, Optional[str]]:
        """Create a sandbox while holding the task-specific create lock."""
        sandbox_metadata = metadata
        sandbox_metadata.pop(WORKSPACE_RESTORE_PENDING, None)
        task_id = sandbox_metadata.get("task_id")
        existing_sandbox = None

        if task_id is not None:
            assert lease is not None
            # Check by task_id only (not subtask_id) to reuse sandbox across subtasks
            try:
                existing_sandbox = self._repository.load_sandbox(
                    str(task_id), require_definitive_result=True
                )
            except Exception:
                return None, SandboxLifecycleUnavailable(
                    "Sandbox storage is unavailable"
                )
            if existing_sandbox and existing_sandbox.metadata.get(
                WORKSPACE_RESTORE_PENDING
            ):
                sandbox_metadata[WORKSPACE_RESTORE_PENDING] = True
            retry_restore = sandbox_metadata.get(WORKSPACE_RESTORE_PENDING, False)
            if existing_sandbox and retry_restore:
                success, error = await self._terminate_sandbox_locked(
                    str(task_id), lease, existing_sandbox, retain_session=True
                )
                if not success:
                    return existing_sandbox, error
            elif (
                existing_sandbox
                and existing_sandbox.status is SandboxStatus.TERMINATING
            ):
                success, error = await self._terminate_sandbox_locked(
                    str(task_id), lease, existing_sandbox
                )
                if not success:
                    return existing_sandbox, error
                existing_sandbox = None
            elif existing_sandbox and existing_sandbox.status == SandboxStatus.RUNNING:
                # Verify container is actually alive via health check
                if existing_sandbox.base_url:
                    is_healthy = await asyncio.to_thread(
                        self._health_checker.check_health_sync,
                        existing_sandbox.base_url,
                    )
                    if is_healthy:
                        return await self._reuse_healthy_sandbox(
                            existing_sandbox,
                            existing_sandbox.base_url,
                            lease,
                            timeout,
                            sandbox_metadata,
                            bot_config,
                        )
                    logger.warning(
                        "[SandboxManager] Existing sandbox %s failed health check, "
                        "will create new sandbox",
                        existing_sandbox.sandbox_id,
                    )
                    success, error = await self._terminate_sandbox_locked(
                        str(task_id), lease, existing_sandbox
                    )
                    if not success:
                        return existing_sandbox, error
                    existing_sandbox = None

        # Create new sandbox
        if workspace_ref:
            sandbox_metadata["workspace_ref"] = workspace_ref
        if bot_config:
            sandbox_metadata["bot_config"] = bot_config

        sandbox = Sandbox.create(
            shell_type=shell_type,
            user_id=user_id,
            user_name=user_name,
            timeout=timeout,
            metadata=sandbox_metadata,
        )
        retry_pending_docker = False
        if sandbox_metadata.get(WORKSPACE_RESTORE_PENDING):
            # A delayed restore for the previous runtime must never resolve this one.
            sandbox.container_name = generate_executor_name(
                sandbox.sandbox_id, uuid.uuid4().hex, sandbox.user_name
            )
        elif (
            EXECUTOR_DISPATCHER_MODE == "docker"
            and existing_sandbox is not None
            and existing_sandbox.status is SandboxStatus.PENDING
        ):
            # Keep submitted names. Rebuild a placeholder from the current user
            # name so GC can still recognize it if this retry is interrupted.
            if existing_sandbox.container_name != Sandbox.provisional_container_name(
                existing_sandbox.sandbox_id, existing_sandbox.user_name
            ):
                sandbox.container_name = existing_sandbox.container_name
            sandbox.last_activity_at = existing_sandbox.last_activity_at
            retry_pending_docker = True

        assert lease is not None
        owner = (lease.lock_name, lease.owner_token)
        unavailable = SandboxLifecycleUnavailable(
            f"Could not publish sandbox {sandbox.sandbox_id} under its lifecycle lease"
        )
        if lease.lost.is_set() or not self._repository.save_sandbox(
            sandbox, lease_owner=owner, reserve=True, previous_runtime=existing_sandbox
        ):
            return sandbox, unavailable
        reservation = replace(sandbox)

        try:
            error = await self._start_sandbox_container(
                sandbox,
                lease=lease,
                reservation=reservation,
                **({"retry_pending_docker": True} if retry_pending_docker else {}),
            )
        except Exception as e:
            error = f"Failed to start container: {e}"
            logger.exception("[SandboxManager] %s", error)

        if lease.lost.is_set():
            return sandbox, unavailable
        if isinstance(error, SandboxLifecycleUnavailable) and (
            sandbox.status is SandboxStatus.PENDING
        ):
            return sandbox, error
        if error and sandbox.status is not SandboxStatus.RUNNING:
            sandbox.set_failed(error)
        else:
            if error or sandbox.metadata.get(WORKSPACE_RESTORE_PENDING):
                # Persist the actual runtime identity before crossing the restore boundary.
                pending = replace(
                    sandbox,
                    status=SandboxStatus.PENDING,
                    base_url=None,
                    metadata={**sandbox.metadata, WORKSPACE_RESTORE_PENDING: True},
                )
                if not self._repository.save_sandbox(
                    pending, lease_owner=owner, previous_runtime=reservation
                ):
                    return sandbox, unavailable
                reservation = pending
                sandbox.metadata[WORKSPACE_RESTORE_PENDING] = True
                self._restoring_tasks.add(sandbox.sandbox_id)

            workspace_error = await self._ensure_sandbox_workspace(sandbox)
            if workspace_error:
                error = workspace_error
                sandbox.set_failed(error)
                sandbox.base_url = None
            elif not lease.lost.is_set():
                restored = await self._restore_sandbox_after_create(sandbox)
                if restored:
                    sandbox.metadata.pop(WORKSPACE_RESTORE_PENDING, None)
                elif sandbox.metadata.get(WORKSPACE_RESTORE_PENDING):
                    error = error or "Workspace archive could not be restored"
                    sandbox.set_failed(error)
                    sandbox.base_url = None

        if lease.lost.is_set() or not self._repository.save_sandbox(
            sandbox, lease_owner=owner, previous_runtime=reservation
        ):
            return sandbox, unavailable

        if error:
            return sandbox, error

        logger.info(
            f"[SandboxManager] Sandbox created: sandbox_id={sandbox.sandbox_id}, "
            f"container={sandbox.container_name}, base_url={sandbox.base_url}"
        )

        return sandbox, None

    async def _reuse_healthy_sandbox(
        self,
        sandbox: Sandbox,
        base_url: str,
        lease: _TaskLifecycleLease,
        timeout: int,
        metadata: Dict[str, Any],
        bot_config: Optional[Dict[str, Any]],
    ) -> Tuple[Sandbox, Optional[str]]:
        error = await self._ensure_sandbox_workspace(sandbox)
        if lease.lost.is_set():
            return sandbox, SANDBOX_LIFECYCLE_LOCK_LOST
        if error:
            sandbox.set_failed(error)
            sandbox.base_url = None
        else:
            # A Skill transport failure must not leave a healthy runtime expired.
            sandbox.extend_timeout(timeout)
            self._merge_activation_metadata(sandbox, metadata, bot_config)
            error = await self._prepare_sandbox_skills(sandbox, base_url, metadata)

        # Workspace or skill preparation can outlive the lease while a new owner
        # creates a replacement. Persist only if both ownership and identity hold.
        if lease.lost.is_set() or not self._repository.save_sandbox(
            sandbox, lease_owner=(lease.lock_name, lease.owner_token)
        ):
            return sandbox, SandboxLifecycleUnavailable(
                f"Could not update sandbox {sandbox.sandbox_id} under its lifecycle lease; retry the request"
            )
        return sandbox, error

    async def _start_sandbox_container(
        self,
        sandbox: Sandbox,
        *,
        lease: _TaskLifecycleLease | None = None,
        reservation: Sandbox | None = None,
        retry_pending_docker: bool = False,
    ) -> Optional[str]:
        """Start the container for a sandbox.

        Args:
            sandbox: Sandbox to start container for

        Returns:
            Error message if failed, None if successful
        """
        try:
            resolved_skills = await self._skill_synchronizer.resolve(sandbox)
        except SandboxSkillSyncError as exc:
            return str(exc)

        # Build task data for executor
        task_data = self._build_sandbox_task(sandbox, resolved_skills)
        if sandbox.metadata.get(WORKSPACE_RESTORE_PENDING):
            task_data.update(executor_name=sandbox.container_name, prepare_only=True)

        # Get executor and create container
        executor = ExecutorDispatcher.get_executor(EXECUTOR_DISPATCHER_MODE)

        if lease is None:
            result = await asyncio.to_thread(executor.submit_executor, task_data, None)
        else:

            def submit_if_owned():
                if lease.lost.is_set():
                    return None
                recovery_name = None
                if retry_pending_docker:
                    try:
                        binding = self._sandbox_cleanup_binding(int(sandbox.sandbox_id))
                        recovery_name = binding.get("executor_name")
                    except (RedisError, ValueError, AttributeError):
                        return {
                            "status": "failed",
                            "retryable": True,
                            "error_msg": "Docker Sandbox binding is unavailable",
                        }
                if lease.lost.is_set() or not self._lifecycle_lock.renew_owned(
                    lease.lock_name, lease.owner_token, SANDBOX_TASK_LOCK_TTL
                ):
                    return None
                if recovery_name:
                    return executor.submit_executor(
                        task_data, None, sandbox_recovery_name=recovery_name
                    )
                return executor.submit_executor(task_data, None)

            result = await asyncio.to_thread(submit_if_owned)
            if result is None or lease.lost.is_set():
                lease.lost.set()
                return SANDBOX_LIFECYCLE_LOCK_LOST

        failed = result.get("status") != "success"
        recovered_id = result.get("recovered_container_id")
        if failed and not recovered_id:
            error = result.get("error_msg", "Unknown error creating container")
            if result.get("retryable"):
                return SandboxLifecycleUnavailable(error)
            return error

        # Get container name
        container_name = result.get("executor_name", sandbox.container_name)
        sandbox.container_name = container_name
        executor_namespace = result.get("executor_namespace") or sandbox.metadata.get(
            "executor_namespace"
        )
        if executor_namespace:
            sandbox.executor_namespace = executor_namespace
            sandbox.metadata["executor_namespace"] = executor_namespace

        if (
            lease is not None
            and reservation is not None
            and (
                sandbox.container_name != reservation.container_name
                or sandbox.executor_namespace != reservation.executor_namespace
            )
        ):
            # Publish the submitted identity while the sandbox is still pending.
            if not await asyncio.to_thread(
                self._repository.save_sandbox,
                sandbox,
                lease_owner=(lease.lock_name, lease.owner_token),
                previous_runtime=reservation,
            ):
                lease.lost.set()
                return SANDBOX_LIFECYCLE_LOCK_LOST
            reservation.container_name = sandbox.container_name
            if lease.lost.is_set():
                return SANDBOX_LIFECYCLE_LOCK_LOST

        if failed:
            # The stopped container's verified identity is needed for archive retries.
            return SandboxLifecycleUnavailable(result["error_msg"])

        # Wait for container to be ready and get base_url
        base_url = await self._wait_for_container_ready(executor, container_name)
        if lease is not None and lease.lost.is_set():
            return SANDBOX_LIFECYCLE_LOCK_LOST

        if recovered_id:
            verify_runtime = getattr(executor, "verify_started_sandbox", None)
            try:
                verified = verify_runtime is not None and await asyncio.to_thread(
                    verify_runtime,
                    int(sandbox.sandbox_id),
                    container_name,
                    recovered_id,
                )
            except (OSError, subprocess.SubprocessError):
                return SandboxLifecycleUnavailable(
                    "Could not verify recovered Docker container before activation"
                )
            if not verified:
                return SandboxLifecycleUnavailable(
                    "Recovered Docker container changed before Sandbox activation"
                )
            if lease is not None and lease.lost.is_set():
                return SANDBOX_LIFECYCLE_LOCK_LOST

        if base_url is None:
            if recovered_id:
                return SandboxLifecycleUnavailable(
                    "Recovered Docker container is still waiting for readiness"
                )
            return f"Container {container_name} failed to become ready"

        try:
            await self._runtime_binder.bind(base_url, sandbox.sandbox_id)
            sandbox.metadata["heartbeat_monitoring"] = "active"
        except Exception as exc:
            sandbox.metadata["heartbeat_monitoring"] = "unavailable"
            logger.warning(
                "[SandboxManager] Optional runtime heartbeat activation failed "
                "sandbox_id=%s error=%s",
                sandbox.sandbox_id,
                exc,
                exc_info=True,
            )

        if lease is not None and lease.lost.is_set():
            return SANDBOX_LIFECYCLE_LOCK_LOST
        sandbox.set_running(base_url)

        try:
            await self._skill_synchronizer.sync(base_url, task_data, resolved_skills)
        except SandboxSkillSyncError as exc:
            if lease is not None and lease.lost.is_set():
                return SANDBOX_LIFECYCLE_LOCK_LOST
            self._record_skill_sync_failure(sandbox, str(exc))
            return str(exc)

        if lease is not None and lease.lost.is_set():
            return SANDBOX_LIFECYCLE_LOCK_LOST
        self._record_skill_sync_success(sandbox, resolved_skills)

        return None

    async def _prepare_sandbox_skills(
        self, sandbox: Sandbox, base_url: str, activation_metadata: Dict[str, Any]
    ) -> Optional[str]:
        """Synchronize newly active Skills before reusing a running sandbox."""
        try:
            resolved = await self._skill_synchronizer.resolve(
                sandbox, activation_metadata=activation_metadata
            )
            desired_fingerprint = resolved.fingerprint
            if sandbox.metadata.get("synced_skill_fingerprint") == desired_fingerprint:
                self._record_skill_sync_success(sandbox, resolved)
                logger.info(
                    "[SandboxManager] Skill sync skipped; fingerprint unchanged "
                    "sandbox_id=%s fingerprint=%s",
                    sandbox.sandbox_id,
                    desired_fingerprint,
                )
                return None
            task = self._build_sandbox_task(sandbox, resolved)
            await self._skill_synchronizer.sync(base_url, task, resolved)
        except SandboxSkillSyncError as exc:
            self._record_skill_sync_failure(sandbox, str(exc))
            return str(exc)
        self._record_skill_sync_success(sandbox, resolved)
        return None

    @staticmethod
    def _record_skill_sync_success(
        sandbox: Sandbox, resolved: ResolvedTaskSkills
    ) -> None:
        """Persist the last successfully deployed Skill configuration."""
        sandbox.metadata["skill_sync_status"] = "ready"
        sandbox.metadata["synced_skill_fingerprint"] = resolved.fingerprint
        sandbox.metadata["synced_required_skills"] = list(resolved.required_skills)
        sandbox.metadata.pop("last_skill_sync_error", None)

    @staticmethod
    def _record_skill_sync_failure(sandbox: Sandbox, error: str) -> None:
        """Record Skill readiness failure without poisoning runtime health."""
        sandbox.metadata["skill_sync_status"] = "failed"
        sandbox.metadata["last_skill_sync_error"] = error

    @staticmethod
    def _merge_activation_metadata(
        sandbox: Sandbox,
        incoming: Dict[str, Any],
        bot_config: Optional[Dict[str, Any]],
    ) -> None:
        """Apply the current activation metadata to a reused sandbox."""
        for key in (
            "auth_token",
            "skill_identity_token",
            "workspace_ref",
            "task_type",
            "e2b_sandbox_id",
            "bot_config",
        ):
            if incoming.get(key):
                sandbox.metadata[key] = incoming[key]

        # Required Skills describe the current activation request. Keeping the
        # union forever would make request-only Skills sticky after their refs
        # disappear from a later chat turn.
        sandbox.metadata["required_skills"] = required_skill_names(incoming)
        if bot_config:
            sandbox.metadata["bot_config"] = bot_config

    async def _wait_for_container_ready(
        self,
        executor,
        container_name: str,
        max_retries: int = SANDBOX_READY_MAX_RETRIES,
        interval: float = SANDBOX_READY_INTERVAL,
    ) -> Optional[str]:
        """Wait for container to be ready and return base_url.

        Args:
            executor: Executor instance
            container_name: Container/Pod name
            max_retries: Maximum number of retries (default from env or 180)
            interval: Interval between retries in seconds (default from env or 1)

        Returns:
            base_url if ready, None otherwise
        """
        for i in range(max_retries):
            result = await asyncio.to_thread(
                executor.get_container_address, container_name
            )
            if result.get("status") == "success":
                base_url = result.get("base_url")
                if base_url:
                    # Check if container is healthy
                    is_healthy = await self._check_container_health(base_url)
                    if is_healthy:
                        logger.info(
                            f"[SandboxManager] Container ready: {container_name}, "
                            f"base_url={base_url}"
                        )
                        return base_url

            logger.debug(
                f"[SandboxManager] Waiting for container {container_name} to be ready "
                f"(attempt {i + 1}/{max_retries})"
            )
            await asyncio.sleep(interval)

        logger.error(
            f"[SandboxManager] Container {container_name} failed to become ready"
        )
        return None

    async def _check_container_health(self, base_url: str) -> bool:
        """Check if container is healthy via HTTP.

        Args:
            base_url: Container base URL (e.g., http://localhost:8080)

        Returns:
            True if healthy, False otherwise
        """
        import httpx

        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                response = await client.get(f"{base_url}/")
                return response.status_code < 500
        except Exception:
            return False

    def _build_sandbox_task(
        self,
        sandbox: Sandbox,
        resolved_skills: Optional[ResolvedTaskSkills] = None,
    ) -> Dict[str, Any]:
        """Build task data for creating a sandbox container.

        Args:
            sandbox: Sandbox to build task for

        Returns:
            Task data dictionary
        """
        bot_config = sandbox.metadata.get("bot_config", {})

        # Extract task_id and subtask_id from metadata if provided
        # These are used to generate unique container names
        task_id = sandbox.metadata.get("task_id", 0)
        subtask_id = sandbox.metadata.get("subtask_id", 0)

        # Build minimal task structure for sandbox
        # The container will wait for execution requests
        task = {
            "task_id": task_id,
            "subtask_id": subtask_id,
            "task_title": f"Sandbox: {sandbox.sandbox_id[:8]}",
            "subtask_title": "Waiting for executions",
            "type": "sandbox",  # Mark as sandbox type
            "prompt": "",  # Empty prompt - wait for executions
            "status": "PENDING",
            "progress": 0,
            "bot": [
                {
                    "id": 0,
                    "name": f"Sandbox-{sandbox.shell_type}",
                    "shell_type": sandbox.shell_type.lower(),
                    "agent_config": bot_config,
                    "system_prompt": "",
                    "mcp_servers": {},
                    "skills": [],
                    "role": "",
                }
            ],
            "user": {
                "id": sandbox.user_id,
                "name": sandbox.user_name,
            },
            "team_id": 0,
            "git_domain": "",
            "git_repo": "",
            "git_repo_id": 0,
            "branch_name": "",
            "git_url": "",
            "executor_image": self._config.executor.executor_image,
            "sandbox_metadata": {
                "sandbox_id": sandbox.sandbox_id,
                "timeout": (
                    sandbox.expires_at - sandbox.created_at
                    if sandbox.expires_at
                    else self._config.timeout.sandbox_default
                ),
            },
        }

        # Add workspace info if provided
        workspace_ref = sandbox.metadata.get("workspace_ref")
        if workspace_ref:
            task["workspace_ref"] = workspace_ref

        # Add auth_token for skill downloads in sandbox
        auth_token = sandbox.metadata.get("auth_token")
        if auth_token:
            task["auth_token"] = auth_token

        # Add skip_git_clone flag for workspace recovery scenarios
        # When restoring from archive, we skip git clone to avoid conflicts
        skip_git_clone = sandbox.metadata.get("skip_git_clone", False)
        if skip_git_clone:
            task["skip_git_clone"] = True

        skill_identity_token = sandbox.metadata.get("skill_identity_token")
        if skill_identity_token:
            task["skill_identity_token"] = skill_identity_token

        if resolved_skills is not None:
            resolved_skills.apply_to_task(task)

        return task

    async def has_cleanup_runtime(self, sandbox_id: str) -> bool:
        """Read the binding without probing or trying to acquire the caller's lease."""
        try:
            sandbox = await asyncio.to_thread(
                self._repository.load_sandbox,
                sandbox_id,
                require_definitive_result=True,
            )
        except Exception as exc:
            raise SandboxExecutionStorageError("Sandbox storage unavailable") from exc
        return sandbox is not None and not sandbox.is_restore_only_record

    async def get_sandbox(
        self,
        sandbox_id: str,
        check_health: bool = True,
        *,
        expected_runtime: Sandbox | None = None,
    ) -> Optional[Sandbox]:
        """Get sandbox by sandbox_id.

        This method loads sandbox metadata from Redis and optionally checks
        container health via HTTP endpoint.

        Args:
            sandbox_id: Sandbox ID (which is task_id as string)
            check_health: If True (default), check container health via HTTP

        Returns:
            Sandbox if found, None otherwise
        """
        try:
            sandbox = self._repository.load_sandbox(
                sandbox_id, require_definitive_result=True
            )
        except Exception as exc:
            logger.warning(
                "Could not load sandbox %s: %s", sandbox_id, type(exc).__name__
            )
            return None
        if (
            sandbox is None
            or sandbox.is_restore_only_record
            or (
                expected_runtime is not None
                and not self._same_sandbox_runtime(expected_runtime, sandbox)
            )
        ):
            return None
        if sandbox.status in (SandboxStatus.TERMINATING, SandboxStatus.TERMINATED):
            return sandbox

        # Optionally check health via HTTP
        if check_health and sandbox.base_url:
            is_healthy = await asyncio.to_thread(
                self._health_checker.check_health_sync, sandbox.base_url
            )
            if not is_healthy:
                logger.info(
                    "[SandboxManager] Sandbox health check failed; cleaning stale "
                    "metadata: sandbox_id=%s container=%s base_url=%s",
                    sandbox.sandbox_id,
                    sandbox.container_name,
                    sandbox.base_url,
                )
                return await self._recheck_unhealthy_sandbox(sandbox, expected_runtime)
            current = self._repository.load_sandbox(sandbox_id)
            if (
                current is None
                or current.is_restore_only_record
                or not self._same_sandbox_runtime(sandbox, current)
            ):
                return None
            return current

        return sandbox

    async def _recheck_unhealthy_sandbox(
        self, sandbox: Sandbox, expected_runtime: Sandbox | None
    ) -> Sandbox | None:
        """Recheck the selected runtime under the same lease used by uploads."""
        sandbox_id = sandbox.sandbox_id
        lease = await self._try_acquire_task_lifecycle_lease(sandbox_id)
        if lease is None:
            return None
        try:
            current = self._repository.load_sandbox(sandbox_id)
            if current is None or current.is_restore_only_record:
                return None
            if not self._same_sandbox_runtime(sandbox, current):
                if expected_runtime is not None:
                    return None
                return (
                    await self.get_sandbox(
                        sandbox_id, check_health=False, expected_runtime=current
                    )
                    if current.base_url
                    and await asyncio.to_thread(
                        self._health_checker.check_health_sync, current.base_url
                    )
                    else None
                )
            if current.base_url and await asyncio.to_thread(
                self._health_checker.check_health_sync, current.base_url
            ):
                return await self.get_sandbox(
                    sandbox_id, check_health=False, expected_runtime=current
                )
            success, reason = await self._terminate_sandbox_locked(
                sandbox_id, lease, current
            )
            if not success:
                logger.warning(
                    "Could not clean up unhealthy sandbox %s: %s", sandbox_id, reason
                )
            return None
        finally:
            await self._release_task_lifecycle_lease(lease)

    async def terminate_sandbox(
        self,
        sandbox_id: str,
        *,
        expected_runtime: Sandbox | None = None,
        owner_token: str | None = None,
    ) -> Tuple[bool, str]:
        """Terminate the selected runtime while holding its lifecycle lease."""
        try:
            sandbox_id = str(int(sandbox_id))
        except ValueError:
            return False, SandboxRuntimeNotFound(f"Sandbox {sandbox_id} not found")
        lease, error = await self._acquire_task_lifecycle_lease(
            sandbox_id, previous_owner=owner_token
        )
        if lease is None:
            return False, error or SandboxLifecycleUnavailable(
                "Sandbox lifecycle coordination is unavailable"
            )
        try:
            return await self._terminate_sandbox_locked(
                sandbox_id, lease, expected_runtime
            )
        finally:
            await self._release_task_lifecycle_lease(lease)

    async def _terminate_sandbox_locked(
        self,
        sandbox_id: str,
        lease: _TaskLifecycleLease,
        expected_runtime: Sandbox | None = None,
        archive: _SandboxArchiveOutcome | None = None,
        *,
        retain_session: bool = False,
    ) -> Tuple[bool, str]:
        try:
            sandbox = self._repository.load_sandbox(
                sandbox_id, require_definitive_result=True
            )
        except Exception as exc:
            logger.warning(
                "Could not verify sandbox %s for termination: %s",
                sandbox_id,
                type(exc).__name__,
            )
            return False, SandboxLifecycleUnavailable("Sandbox storage is unavailable")
        if sandbox is None or (
            expected_runtime is not None
            and not self._same_sandbox_runtime(expected_runtime, sandbox)
        ):
            return False, SandboxRuntimeNotFound(f"Sandbox {sandbox_id} not found")

        if sandbox.status is SandboxStatus.TERMINATED:
            if sandbox.is_restore_only_record and not retain_session:
                return False, SandboxRuntimeNotFound(f"Sandbox {sandbox_id} not found")
            return True, f"Sandbox {sandbox_id} already terminated"

        logger.info(f"[SandboxManager] Terminating sandbox: {sandbox_id}")

        if not self._prepare_sandbox_termination(sandbox, lease, archive):
            return False, SandboxLifecycleUnavailable(
                f"Could not mark sandbox {sandbox_id} as terminating"
            )

        def delete() -> Tuple[bool, str]:
            if not sandbox.cleanup_container_removed and (
                not self._delete_sandbox_container(sandbox, lease)
                or not self._record_container_removal(sandbox, lease)
            ):
                return False, SandboxLifecycleUnavailable(
                    f"Could not delete sandbox {sandbox_id}"
                )
            if retain_session:
                # Reserve the replacement without losing the restore obligation.
                return True, f"Sandbox {sandbox_id} runtime removed"
            if not self._repository.delete_sandbox_if_current(
                sandbox_id, sandbox, lease_owner=(lease.lock_name, lease.owner_token)
            ):
                return False, SandboxLifecycleUnavailable(
                    f"Could not clear sandbox {sandbox_id} metadata"
                )
            return True, f"Sandbox {sandbox_id} terminated successfully"

        return await self._await_sandbox_deletion(delete)

    def _prepare_sandbox_termination(
        self,
        sandbox: Sandbox,
        lease: _TaskLifecycleLease,
        archive: _SandboxArchiveOutcome | None = None,
        *,
        require_definitive_result: bool = False,
    ) -> bool:
        archive_name = (
            archive.name
            if archive
            in (_SandboxArchiveOutcome.ARCHIVED, _SandboxArchiveOutcome.EMPTY)
            else sandbox.cleanup_archive
        )
        if (
            sandbox.status is SandboxStatus.TERMINATING
            and sandbox.cleanup_archive == archive_name
        ):
            return True
        sandbox.set_terminating()
        sandbox.cleanup_archive = archive_name
        return self._repository.save_sandbox(
            sandbox,
            lease_owner=(lease.lock_name, lease.owner_token),
            require_definitive_result=require_definitive_result,
        )

    def _record_container_removal(
        self,
        sandbox: Sandbox,
        lease: _TaskLifecycleLease,
        *,
        require_definitive_result: bool = False,
    ) -> bool:
        """Record removal after the old runtime's callback binding was revoked."""
        sandbox.cleanup_container_removed = True
        return self._repository.save_sandbox(
            sandbox,
            lease_owner=(lease.lock_name, lease.owner_token),
            require_definitive_result=require_definitive_result,
        )

    @staticmethod
    async def _await_sandbox_deletion(
        delete: Callable[[], _LifecycleResult],
    ) -> _LifecycleResult:
        return await SandboxManager._await_lifecycle_operation(
            asyncio.to_thread(delete)
        )

    @staticmethod
    async def _await_lifecycle_operation(
        operation: Awaitable[_LifecycleResult],
    ) -> _LifecycleResult:
        """Keep the caller's lease until the worker finishes, even if cancelled twice."""
        worker = asyncio.ensure_future(operation)
        cancelled = False
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                cancelled = True
        result = worker.result()
        if cancelled:
            raise asyncio.CancelledError
        return result

    def _delete_sandbox_container(
        self, sandbox: Sandbox, lease: _TaskLifecycleLease
    ) -> bool:
        try:
            if not self._renew_deletion_lease(lease):
                return False
            task_id = int(sandbox.sandbox_id)
            binding = self._sandbox_cleanup_binding(task_id)
            executor = ExecutorDispatcher.get_executor(EXECUTOR_DISPATCHER_MODE)
            target = self._docker_sandbox_deletion_target(
                executor, sandbox.container_name, binding
            )
            archived_id = sandbox.metadata.get(_ARCHIVED_DOCKER_CONTAINER_ID)
            if archived_id is not None:
                if (
                    EXECUTOR_DISPATCHER_MODE != "docker"
                    or not isinstance(archived_id, str)
                    or not re.fullmatch(r"[0-9a-f]{64}", archived_id)
                    or (binding and target.get("expected_container_id") != archived_id)
                ):
                    return False
                if not binding:
                    return self._docker_container_is_absent(executor, archived_id) and (
                        self._revoke_sandbox_cleanup_binding(task_id, binding, lease)
                    )
                target = {"expected_container_id": archived_id}
            result = executor.delete_executor(
                sandbox.container_name,
                can_delete=lambda: self._renew_deletion_lease(lease),
                **target,
            )

            # Fallback: if pod not found by name, try to delete by task_id label
            if not target and result.get("status") == "not_found":
                if not self._renew_deletion_lease(lease):
                    return False
                logger.info(
                    f"[SandboxManager] Pod not found by name '{sandbox.container_name}', "
                    f"trying to delete by task_id: {sandbox.sandbox_id}"
                )
                result = executor.delete_executor_by_task_id(
                    str(int(sandbox.sandbox_id)),
                    sandbox_only=True,
                    can_delete=lambda: self._renew_deletion_lease(lease),
                )

            if result.get("status") not in ("success", "not_found"):
                logger.warning(
                    f"[SandboxManager] Failed to delete container: {result.get('error_msg')}"
                )
                return False
            return self._revoke_sandbox_cleanup_binding(
                task_id, binding, lease, result, sandbox.container_name
            )
        except Exception as e:
            logger.warning(f"[SandboxManager] Error deleting container: {e}")
            return False

    @staticmethod
    def _docker_sandbox_deletion_target(
        executor: Any, container_name: str, binding: dict[str, Any]
    ) -> dict[str, str]:
        container_id = binding.get("container_id")
        if (
            isinstance(executor, DockerExecutor)
            and container_id
            and binding.get("executor_name") == container_name
        ):
            return {"expected_container_id": container_id}
        return {}

    def _sandbox_cleanup_binding(self, task_id: int) -> dict[str, Any]:
        return (
            self._repository.load_executor_binding_full(
                task_id, sandbox=True, include_expired_owner=True
            )
            or {}
        )

    def _revoke_sandbox_cleanup_binding(
        self,
        task_id: int,
        binding: dict[str, Any],
        lease: _TaskLifecycleLease,
        removal: Dict[str, Any] | None = None,
        container_name: str | None = None,
        *,
        require_definitive_result: bool = False,
    ) -> bool:
        if lease.lost.is_set():
            return False
        if binding and removal:
            binding_name = binding.get("executor_name")
            confirmed = removal.get("confirmed_container_ids")
            if confirmed:
                removed_id = confirmed.get(binding_name)
                if not removed_id:
                    return False
            else:
                removed_id = removal.get("container_id")
                if removed_id and container_name and binding_name != container_name:
                    return False
            if removed_id and binding.get("container_id") not in (None, removed_id):
                return False
        revoked = self._repository.revoke_executor_binding(
            task_id,
            expected_executor_name=binding.get("executor_name") or "",
            expected_callback_token=binding.get("callback_token") or "",
            expected_container_id=binding.get("container_id") or "",
            expect_missing=not binding,
            sandbox=True,
            lease_owner=(lease.lock_name, lease.owner_token),
        )
        if revoked is None and require_definitive_result:
            raise ExecutionStorageUnavailable(
                "Could not revoke sandbox executor binding"
            )
        return revoked is True

    def _renew_deletion_lease(self, lease: _TaskLifecycleLease) -> bool:
        return not lease.lost.is_set() and self._lifecycle_lock.renew_owned(
            lease.lock_name, lease.owner_token, SANDBOX_TASK_LOCK_TTL
        )

    async def cleanup_stale_sandboxes(
        self,
        *,
        inactive_hours: float = 24,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """Clean up sandboxes inactive longer than inactive_hours."""
        max_age_seconds = inactive_hours * 3600
        cutoff = time.time() - max_age_seconds
        result: Dict[str, Any] = {
            "target": "sandboxes",
            "inactive_hours": inactive_hours,
            "dry_run": dry_run,
            "deleted": [],
            "skipped": [],
            "failed": [],
        }

        for raw_sandbox_id in self._repository.get_active_sandbox_ids():
            sandbox_id = self._normalize_sandbox_id(raw_sandbox_id)
            sandbox = self._repository.load_sandbox(sandbox_id)
            if sandbox is None:
                result["failed"].append(
                    {"sandbox_id": sandbox_id, "reason": "sandbox_not_found"}
                )
                continue

            if sandbox.last_activity_at > cutoff:
                result["skipped"].append(
                    self._recent_sandbox_cleanup_result(sandbox, max_age_seconds)
                )
                continue

            if dry_run:
                result["skipped"].append(
                    {"sandbox_id": sandbox.sandbox_id, "reason": "dry_run"}
                )
                continue

            archive = (
                await self._archive_sandbox_before_cleanup(sandbox)
                if not sandbox.cleanup_container_removed or sandbox.cleanup_archive
                else None
            )
            if archive in (
                _SandboxArchiveOutcome.FAILED,
                _SandboxArchiveOutcome.DISABLED,
            ):
                result["failed"].append(
                    {"sandbox_id": sandbox.sandbox_id, "reason": "archive_failed"}
                )
                continue

            lease = await self._try_acquire_task_lifecycle_lease(sandbox_id)
            if lease is None:
                result["skipped"].append(
                    {"sandbox_id": sandbox_id, "reason": "lifecycle_busy"}
                )
                continue

            try:
                # The archive does not hold the lease. Validate again before deletion.
                refreshed = self._repository.load_sandbox(sandbox_id)
                if refreshed is None:
                    result["skipped"].append(
                        {"sandbox_id": sandbox_id, "reason": "sandbox_not_found"}
                    )
                    continue
                if not self._same_sandbox_runtime(sandbox, refreshed):
                    result["skipped"].append(
                        {"sandbox_id": sandbox_id, "reason": "sandbox_replaced"}
                    )
                    continue
                if refreshed.last_activity_at > cutoff:
                    result["skipped"].append(
                        self._recent_sandbox_cleanup_result(refreshed, max_age_seconds)
                    )
                    continue
                success, message = await self._terminate_sandbox_locked(
                    sandbox_id, lease, refreshed, archive
                )
            finally:
                await self._release_task_lifecycle_lease(lease)

            if success:
                result["deleted"].append(
                    {
                        "sandbox_id": sandbox.sandbox_id,
                        "container_name": sandbox.container_name,
                    }
                )
            else:
                result["failed"].append(
                    {
                        "sandbox_id": sandbox.sandbox_id,
                        "reason": "delete_failed",
                        "error": message,
                    }
                )

        return result

    def _recent_sandbox_cleanup_result(
        self, sandbox: Sandbox, max_age_seconds: float
    ) -> Dict[str, str]:
        return {
            "sandbox_id": sandbox.sandbox_id,
            "reason": "not_stale",
            "last_activity_at": self._format_timestamp(sandbox.last_activity_at),
            "eligible_after": self._format_timestamp(
                sandbox.last_activity_at + max_age_seconds
            ),
        }

    @staticmethod
    def _same_sandbox_runtime(previous: Sandbox, current: Sandbox) -> bool:
        return (
            previous.created_at == current.created_at
            and previous.container_name == current.container_name
        )

    async def cleanup_sandbox_by_task_id(
        self,
        *,
        task_id: int,
        dry_run: bool = False,
        archive_before_delete: bool = True,
        delete_on_archive_failure: bool = False,
    ) -> Dict[str, Any]:
        """Clean up one sandbox runtime by task ID without an age threshold."""
        sandbox_id = str(task_id)
        result: Dict[str, Any] = {
            "target": "sandbox",
            "task_id": task_id,
            "sandbox_id": sandbox_id,
            "dry_run": dry_run,
            "archive_before_delete": archive_before_delete,
            "delete_on_archive_failure": delete_on_archive_failure,
            "sandbox_found": False,
            "deleted": False,
            "redis_cleared": False,
            "archived": False,
            "delete_attempts": [],
        }
        try:
            sandbox = self._repository.load_sandbox(
                sandbox_id, require_definitive_result=True
            )
        except Exception as error:
            logger.warning(
                "Could not verify sandbox %s for cleanup: %s",
                sandbox_id,
                type(error).__name__,
            )
            return {**result, "skipped": True, "reason": "sandbox_lookup_failed"}

        if sandbox is not None:
            result["sandbox_found"] = True
            result["container_name"] = sandbox.container_name
            result["status"] = sandbox.status.value

        if dry_run:
            return {**result, "skipped": True, "reason": "dry_run"}

        try:
            lease = await self._try_acquire_task_lifecycle_lease(
                sandbox_id, require_definitive_result=True
            )
        except DistributedLockUnavailableError:
            return {**result, "skipped": True, "reason": "sandbox_storage_unavailable"}
        if lease is None:
            return {**result, "skipped": True, "reason": "lifecycle_busy"}
        try:
            try:
                current = self._repository.load_sandbox(
                    sandbox_id, require_definitive_result=True
                )
            except Exception as error:
                logger.warning(
                    "Could not recheck sandbox %s for cleanup: %s",
                    sandbox_id,
                    type(error).__name__,
                )
                return {**result, "skipped": True, "reason": "sandbox_lookup_failed"}
            if (sandbox is None) != (current is None) or (
                sandbox is not None
                and current is not None
                and not self._same_sandbox_runtime(sandbox, current)
            ):
                return {**result, "skipped": True, "reason": "sandbox_replaced"}
            if current is not None:
                if current.status is SandboxStatus.TERMINATED:
                    return {**result, "deleted": True, "reason": "already_terminated"}
                archive = None
                if archive_before_delete and (
                    not current.cleanup_container_removed or current.cleanup_archive
                ):
                    archive = await self._archive_sandbox_before_cleanup(current)
                    result["archived"] = archive is _SandboxArchiveOutcome.ARCHIVED
                    if (
                        archive
                        in (
                            _SandboxArchiveOutcome.FAILED,
                            _SandboxArchiveOutcome.DISABLED,
                        )
                        and not delete_on_archive_failure
                    ):
                        return {**result, "skipped": True, "reason": "archive_failed"}
                    refreshed = self._repository.load_sandbox(sandbox_id)
                    if refreshed is None or not self._same_sandbox_runtime(
                        current, refreshed
                    ):
                        return {**result, "skipped": True, "reason": "sandbox_replaced"}
                    if refreshed.last_activity_at != current.last_activity_at:
                        return {
                            **result,
                            "skipped": True,
                            "reason": "sandbox_became_active",
                        }
                    current = refreshed
                if not self._prepare_sandbox_termination(
                    current, lease, archive, require_definitive_result=True
                ):
                    reason = (
                        "sandbox_storage_unavailable"
                        if lease.storage_unavailable
                        else "delete_failed"
                    )
                    return {**result, "skipped": True, "reason": reason}
            cleanup = await self._await_sandbox_deletion(
                lambda: self._delete_task_sandbox(sandbox_id, current, lease, result)
            )
            if lease.storage_unavailable and not cleanup["redis_cleared"]:
                return {
                    **cleanup,
                    "skipped": True,
                    "reason": "sandbox_storage_unavailable",
                }
            return cleanup
        except ExecutionStorageUnavailable:
            return {**result, "skipped": True, "reason": "sandbox_storage_unavailable"}
        finally:
            await self._release_task_lifecycle_lease(lease)

    def _delete_task_sandbox(
        self,
        sandbox_id: str,
        sandbox: Sandbox | None,
        lease: _TaskLifecycleLease,
        result: Dict[str, Any],
    ) -> Dict[str, Any]:
        try:
            if sandbox is not None and sandbox.cleanup_container_removed:
                result["redis_cleared"] = self._repository.delete_sandbox_if_current(
                    sandbox_id,
                    sandbox,
                    lease_owner=(lease.lock_name, lease.owner_token),
                    require_definitive_result=True,
                )
                return {
                    **result,
                    "skipped": not result["redis_cleared"],
                    "reason": (
                        "sandbox_metadata_cleared"
                        if result["redis_cleared"]
                        else "delete_failed"
                    ),
                }
            if not self._renew_deletion_lease(lease):
                return {**result, "skipped": True, "reason": "lifecycle_busy"}
            task_id = int(sandbox_id)
            tracked = (
                sandbox is not None
                or self._repository.get_sandbox_activity_score(sandbox_id) is not None
            )
            binding = self._sandbox_cleanup_binding(task_id) if tracked else {}
            executor = ExecutorDispatcher.get_executor(EXECUTOR_DISPATCHER_MODE)
            container_name = sandbox.container_name if sandbox is not None else None
            delete_status = None
            target = {}
            if sandbox is not None and sandbox.container_name:
                target = self._docker_sandbox_deletion_target(
                    executor, sandbox.container_name, binding
                )
                delete_status = executor.delete_executor(
                    sandbox.container_name,
                    can_delete=lambda: self._renew_deletion_lease(lease),
                    **target,
                )
                result["delete_attempts"].append(
                    {
                        "mode": "container_name",
                        "container_name": container_name,
                        "result": delete_status,
                    }
                )

            if (
                not target
                and not lease.lost.is_set()
                and (not delete_status or delete_status.get("status") != "success")
            ):
                if not self._renew_deletion_lease(lease):
                    return {**result, "skipped": True, "reason": "lifecycle_busy"}
                fallback = executor.delete_executor_by_task_id(
                    sandbox_id,
                    sandbox_only=True,
                    can_delete=lambda: self._renew_deletion_lease(lease),
                )
                result["delete_attempts"].append(
                    {
                        "mode": "task_id",
                        "task_id": sandbox_id,
                        "result": fallback,
                    }
                )
                # Confirm the exact target when label-based cleanup follows a
                # failed named deletion.
                named_status = (delete_status or {}).get("status")
                fallback_status = (fallback or {}).get("status")
                if (
                    named_status in {None, "not_found"}
                    or (named_status == "unauthorized" and fallback_status == "success")
                    or (
                        fallback_status in {"success", "not_found"}
                        and (
                            container_name in fallback.get("deleted_containers", [])
                            or container_name in fallback.get("absent_containers", [])
                        )
                    )
                ):
                    delete_status = fallback
            result["delete_result"] = delete_status
            status = (delete_status or {}).get("status")
            result["deleted"] = status == "success"
            if status in ("success", "not_found"):
                result["redis_cleared"] = (
                    (
                        not tracked
                        or self._revoke_sandbox_cleanup_binding(
                            task_id,
                            binding,
                            lease,
                            delete_status,
                            container_name,
                            require_definitive_result=True,
                        )
                    )
                    and (
                        sandbox is None
                        or self._record_container_removal(
                            sandbox, lease, require_definitive_result=True
                        )
                    )
                ) and self._repository.delete_sandbox_if_current(
                    sandbox_id,
                    sandbox,
                    lease_owner=(lease.lock_name, lease.owner_token),
                    require_definitive_result=True,
                )
        except (
            ExecutionStorageUnavailable,
            RedisError,
            DistributedLockUnavailableError,
        ):
            return {**result, "skipped": True, "reason": "sandbox_storage_unavailable"}
        except Exception as e:
            result["delete_result"] = {"status": "failed", "error_msg": str(e)}

        if result["deleted"] and result["redis_cleared"]:
            result["skipped"] = False
            result["reason"] = "sandbox_deleted"
        elif result["redis_cleared"]:
            result["skipped"] = False
            result["reason"] = "sandbox_metadata_cleared"
        else:
            result["skipped"] = True
            result["reason"] = "delete_failed"

        delete_result = result.get("delete_result") or {}
        runtime_status = delete_result.get("status")
        if runtime_status not in {"success", "not_found"}:
            return {**result, "skipped": False, "reason": "delete_failed"}

        # Reuse the fenced cleanup outcome, including storage failures.
        # A second unconditional delete here could remove a replacement session.
        if not result["redis_cleared"]:
            return {
                **result,
                "skipped": True,
                "reason": (
                    "sandbox_metadata_cleanup_failed"
                    if sandbox is None
                    else "delete_failed"
                ),
            }

        if result["deleted"]:
            result["reason"] = "sandbox_deleted"
        else:
            result["reason"] = "sandbox_metadata_cleared"
        result["skipped"] = False
        return result

    async def _archive_sandbox_before_cleanup(
        self, sandbox: Sandbox
    ) -> _SandboxArchiveOutcome:
        """Request a backup and distinguish an empty sandbox from a failure."""
        if sandbox.metadata.get(WORKSPACE_RESTORE_PENDING):
            # Cleanup must preserve the prior archive over any partial restore.
            return _SandboxArchiveOutcome.EMPTY
        if sandbox.cleanup_archive == _SandboxArchiveOutcome.ARCHIVED.name:
            return _SandboxArchiveOutcome.ARCHIVED
        if sandbox.cleanup_archive == _SandboxArchiveOutcome.EMPTY.name:
            return _SandboxArchiveOutcome.EMPTY
        task_id = sandbox.metadata.get("task_id")
        if task_id is None:
            logger.info(
                "[SandboxManager] Skipping sandbox archive without task_id: %s",
                sandbox.sandbox_id,
            )
            return _SandboxArchiveOutcome.FAILED

        url = (
            f"{TASK_API_DOMAIN.rstrip('/')}/api/internal/workspace-archives/"
            f"{task_id}/archive-sandbox"
        )
        payload = self._build_sandbox_archive_payload(sandbox)
        data = await self._post_workspace_archive_callback(
            url=url,
            payload=payload,
            action="archive",
            sandbox=sandbox,
        )
        if data is not None and data.get("archive_disabled") is True:
            return _SandboxArchiveOutcome.DISABLED
        if data is None or data.get("success") is not True:
            return _SandboxArchiveOutcome.FAILED
        archive = data.get("archive")
        if "archive" in data and archive is None:
            return _SandboxArchiveOutcome.EMPTY
        storage_key = archive.get("storageKey") if isinstance(archive, dict) else None
        if isinstance(storage_key, str) and storage_key.strip():
            return _SandboxArchiveOutcome.ARCHIVED
        logger.warning(
            "[SandboxManager] Invalid archive result for sandbox %s",
            sandbox.sandbox_id,
        )
        return _SandboxArchiveOutcome.FAILED

    async def _restore_sandbox_after_create(self, sandbox: Sandbox) -> bool:
        """Request backend to restore a sandbox runtime after creation."""
        task_id = sandbox.metadata.get("task_id")
        if task_id is None:
            return False

        url = (
            f"{TASK_API_DOMAIN.rstrip('/')}/api/internal/workspace-archives/"
            f"{task_id}/restore-sandbox"
        )
        payload = self._build_sandbox_archive_payload(sandbox)
        data = await self._post_workspace_archive_callback(
            url=url,
            payload=payload,
            action="restore",
            sandbox=sandbox,
        )
        return data is not None and data.get("success") is True

    @trace_async(
        span_name="sandbox.ensure_workspace",
        tracer_name="executor_manager.sandbox",
        extract_attributes=lambda self, sandbox: {
            "task.id": str(sandbox.sandbox_id),
        },
    )
    async def _ensure_sandbox_workspace(self, sandbox: Sandbox) -> Optional[str]:
        """Ensure required sandbox directories exist in the runtime."""
        task_id = sandbox.metadata.get("task_id")
        if task_id is None:
            return "Failed to initialize sandbox workspace: task_id is missing"
        if not sandbox.base_url:
            return "Failed to initialize sandbox workspace: base_url is missing"

        url = f"{sandbox.base_url.rstrip('/')}/api/runtime/prepare"
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                response = await client.post(url, json={"task_id": int(task_id)})
                if response.status_code == httpx.codes.NOT_FOUND:
                    return await self._ensure_legacy_sandbox_workspace(
                        client, sandbox, int(task_id)
                    )
                response.raise_for_status()
                paths = response.json()
                logger.info(
                    "[SandboxManager] Runtime paths resolved sandbox_id=%s "
                    "home=%s workspace=%s executor_home=%s workbench_home=%s",
                    sandbox.sandbox_id,
                    paths.get("home_path"),
                    paths.get("workspace_path"),
                    paths.get("executor_home"),
                    paths.get("workbench_home"),
                )
            return None
        except httpx.HTTPStatusError as exc:
            return f"Failed to initialize sandbox workspace: HTTP {exc.response.status_code}"
        except Exception as exc:
            return f"Failed to initialize sandbox workspace: {exc}"

    async def _ensure_legacy_sandbox_workspace(
        self, client: httpx.AsyncClient, sandbox: Sandbox, task_id: int
    ) -> None:
        """Preserve the old protocol only when runtime/prepare is unavailable."""
        logger.info(
            "[SandboxManager] Legacy Executor directory protocol sandbox_id=%s",
            sandbox.sandbox_id,
        )
        url = f"{sandbox.base_url.rstrip('/')}/filesystem.Filesystem/MakeDir"
        for path in ("/home/user", f"/workspace/{task_id}"):
            response = await client.post(
                url,
                json={"path": path},
                headers={"Content-Type": "application/json"},
            )
            if response.status_code != httpx.codes.CONFLICT:
                response.raise_for_status()

    def _build_sandbox_archive_payload(self, sandbox: Sandbox) -> Dict[str, str]:
        """Build backend archive/restore callback payload for a sandbox."""
        return {
            "executor_name": sandbox.container_name,
            "executor_namespace": sandbox.executor_namespace
            or sandbox.metadata.get("executor_namespace")
            or "",
        }

    async def _post_workspace_archive_callback(
        self,
        *,
        url: str,
        payload: Dict[str, str],
        action: str,
        sandbox: Sandbox,
    ) -> Dict[str, Any] | None:
        """Post a sandbox archive/restore request to backend without raising."""
        if not INTERNAL_SERVICE_TOKEN:
            logger.error(
                "[SandboxManager] Cannot %s sandbox %s without INTERNAL_SERVICE_TOKEN",
                action,
                sandbox.sandbox_id,
            )
            return None
        try:
            async with httpx.AsyncClient(timeout=130.0) as client:
                response = await client.post(
                    url,
                    json=payload,
                    headers={"Authorization": f"Bearer {INTERNAL_SERVICE_TOKEN}"},
                )
                if (
                    action == "archive"
                    and response.status_code == httpx.codes.CONFLICT
                    and response.json() == {"detail": "workspace_archive_disabled"}
                ):
                    return {"archive_disabled": True}
                response.raise_for_status()
                data = response.json()
                success = bool(data.get("success", True))
                if not success:
                    logger.warning(
                        "[SandboxManager] Sandbox %s callback returned success=false "
                        "sandbox_id=%s",
                        action,
                        sandbox.sandbox_id,
                    )
                return data if success else None
        except httpx.HTTPStatusError as exc:
            logger.warning(
                "[SandboxManager] Sandbox %s callback failed sandbox_id=%s "
                "status=%s",
                action,
                sandbox.sandbox_id,
                exc.response.status_code,
            )
            return None
        except Exception as exc:
            logger.warning(
                "[SandboxManager] Sandbox %s callback error sandbox_id=%s error=%s",
                action,
                sandbox.sandbox_id,
                type(exc).__name__,
            )
            return None

    def _normalize_sandbox_id(self, sandbox_id: Any) -> str:
        """Normalize Redis sandbox IDs to strings."""
        if isinstance(sandbox_id, bytes):
            return sandbox_id.decode("utf-8")
        return str(sandbox_id)

    def _format_timestamp(self, timestamp: float) -> str:
        """Format a Unix timestamp as an ISO string."""
        return datetime.fromtimestamp(timestamp, tz=timezone.utc).isoformat()

    async def keep_alive(
        self,
        sandbox_id: str,
        additional_timeout: Optional[int] = None,
        *,
        expected_runtime: Sandbox | None = None,
    ) -> Tuple[Optional[Sandbox], Optional[str]]:
        """Extend sandbox timeout.

        Args:
            sandbox_id: Sandbox ID (which is task_id as string)
            additional_timeout: Additional seconds to add (defaults to config)

        Returns:
            Tuple of (updated Sandbox, error_message or None)
        """
        if additional_timeout is None:
            additional_timeout = self._config.timeout.sandbox_default
        if expected_runtime is None:
            try:
                sandbox_id = str(int(sandbox_id))
            except ValueError:
                return None, SandboxRuntimeNotFound(f"Sandbox {sandbox_id} not found")
            try:
                expected_runtime = self._repository.load_sandbox(
                    sandbox_id, require_definitive_result=True
                )
            except Exception:
                return None, SandboxLifecycleUnavailable(
                    "Sandbox storage is unavailable"
                )
            if expected_runtime is None or expected_runtime.is_restore_only_record:
                return None, SandboxRuntimeNotFound(f"Sandbox {sandbox_id} not found")
        sandbox, error = await self.refresh_sandbox_activity(
            sandbox_id,
            expected_runtime=expected_runtime,
            additional_timeout=additional_timeout,
            require_active=True,
        )
        if sandbox is not None:
            logger.info(
                "[SandboxManager] Sandbox keep-alive: %s, new expiry=%s",
                sandbox_id,
                sandbox.expires_at,
            )
        return sandbox, error

    async def refresh_sandbox_activity(
        self,
        sandbox_id: str,
        *,
        expected_runtime: Sandbox | None = None,
        additional_timeout: int | None = None,
        require_active: bool = False,
    ) -> Tuple[Optional[Sandbox], Optional[str]]:
        """Persist activity only while the current runtime is protected from cleanup."""
        lease, error = await self._acquire_task_lifecycle_lease(sandbox_id)
        if lease is None:
            return None, error
        try:
            return self._refresh_sandbox_activity_locked(
                sandbox_id,
                lease=lease,
                expected_runtime=expected_runtime,
                additional_timeout=additional_timeout,
                require_active=require_active,
            )
        finally:
            await self._release_task_lifecycle_lease(lease)

    @asynccontextmanager
    async def sandbox_workspace_write(self, sandbox: Sandbox) -> AsyncIterator[None]:
        """Keep a proxied workspace write ordered with cleanup snapshots."""
        sandbox_id = sandbox.sandbox_id
        lease, error = await self._acquire_task_lifecycle_lease(sandbox_id)
        if lease is None:
            raise SandboxWorkspaceWriteUnavailable(error)
        try:
            active, error = self._refresh_sandbox_activity_locked(
                sandbox_id, lease=lease, expected_runtime=sandbox, require_active=False
            )
            if active is None:
                raise SandboxWorkspaceWriteUnavailable(error)
            yield
            active, error = self._refresh_sandbox_activity_locked(
                sandbox_id, lease=lease, expected_runtime=sandbox, require_active=False
            )
            if active is None:
                raise SandboxWorkspaceWriteUnavailable(error)
        finally:
            await self._release_task_lifecycle_lease(lease)

    def _refresh_sandbox_activity_locked(
        self,
        sandbox_id: str,
        *,
        lease: _TaskLifecycleLease,
        expected_runtime: Sandbox | None,
        additional_timeout: int | None = None,
        require_active: bool,
    ) -> Tuple[Optional[Sandbox], Optional[str]]:
        try:
            sandbox = self._repository.load_sandbox(
                sandbox_id, require_definitive_result=True
            )
        except Exception:
            return None, SandboxLifecycleUnavailable("Sandbox storage is unavailable")
        if lease.lost.is_set():
            return None, SANDBOX_LIFECYCLE_LOCK_LOST
        if sandbox is None or sandbox.is_restore_only_record:
            return None, SandboxRuntimeNotFound(f"Sandbox {sandbox_id} not found")
        if expected_runtime is not None and not self._same_sandbox_runtime(
            expected_runtime, sandbox
        ):
            return None, SandboxRuntimeNotFound(f"Sandbox {sandbox_id} was replaced")
        if sandbox.status in (
            SandboxStatus.TERMINATING,
            SandboxStatus.TERMINATED,
        ) or (require_active and not sandbox.is_active()):
            return (
                None,
                f"Sandbox {sandbox_id} is not active (status: {sandbox.status.value})",
            )

        if additional_timeout is None:
            sandbox.touch()
        else:
            sandbox.extend_timeout(additional_timeout)
        if not self._repository.save_sandbox(
            sandbox, lease_owner=(lease.lock_name, lease.owner_token)
        ):
            return None, SandboxLifecycleUnavailable(
                f"Could not update sandbox {sandbox_id} activity"
            )
        return sandbox, None

    async def pause_sandbox(self, sandbox_id: str) -> Tuple[bool, str]:
        """Pause a running sandbox (E2B standard).

        This pauses the Docker container, preserving its state.

        Args:
            sandbox_id: Sandbox ID (which is task_id as string)

        Returns:
            Tuple of (success, message)
        """
        sandbox = self._repository.load_sandbox(sandbox_id)
        if sandbox is None:
            return False, f"Sandbox {sandbox_id} not found"

        if sandbox.status != SandboxStatus.RUNNING:
            return (
                False,
                f"Sandbox {sandbox_id} is not running (status: {sandbox.status.value})",
            )

        logger.info(f"[SandboxManager] Pausing sandbox: {sandbox_id}")

        try:
            # Pause the Docker container
            from executor_manager.executors.docker.utils import pause_container

            result = pause_container(sandbox.container_name)
            if result.get("status") != "success":
                return False, result.get("error_msg", "Failed to pause container")

            # Update sandbox state
            sandbox.status = SandboxStatus.PENDING  # Use PENDING as "paused" state
            sandbox.metadata["paused"] = True
            sandbox.metadata["paused_at"] = time.time()
            self._repository.save_sandbox(sandbox)

            logger.info(f"[SandboxManager] Sandbox paused: {sandbox_id}")
            return True, f"Sandbox {sandbox_id} paused successfully"

        except Exception as e:
            error_msg = f"Failed to pause sandbox: {str(e)}"
            logger.error(f"[SandboxManager] {error_msg}", exc_info=True)
            return False, error_msg

    async def resume_sandbox(self, sandbox_id: str) -> Tuple[bool, str]:
        """Resume a paused sandbox (E2B standard).

        This unpauses the Docker container.

        Args:
            sandbox_id: Sandbox ID (which is task_id as string)

        Returns:
            Tuple of (success, message)
        """
        sandbox = self._repository.load_sandbox(sandbox_id)
        if sandbox is None:
            return False, f"Sandbox {sandbox_id} not found"

        if not sandbox.metadata.get("paused"):
            return False, f"Sandbox {sandbox_id} is not paused"

        logger.info(f"[SandboxManager] Resuming sandbox: {sandbox_id}")

        try:
            # Unpause the Docker container
            from executor_manager.executors.docker.utils import unpause_container

            result = unpause_container(sandbox.container_name)
            if result.get("status") != "success":
                return False, result.get("error_msg", "Failed to resume container")

            # Update sandbox state
            sandbox.status = SandboxStatus.RUNNING
            sandbox.metadata.pop("paused", None)
            sandbox.metadata.pop("paused_at", None)
            self._repository.save_sandbox(sandbox)

            logger.info(f"[SandboxManager] Sandbox resumed: {sandbox_id}")
            return True, f"Sandbox {sandbox_id} resumed successfully"

        except Exception as e:
            error_msg = f"Failed to resume sandbox: {str(e)}"
            logger.error(f"[SandboxManager] {error_msg}", exc_info=True)
            return False, error_msg

    # =========================================================================
    # Execution Management
    # =========================================================================

    async def create_execution(
        self,
        sandbox_id: str,
        prompt: str,
        timeout: Optional[int] = None,
        metadata: Optional[Dict[str, Any]] = None,
        *,
        expected_runtime: Sandbox | None = None,
    ) -> Tuple[Optional[Execution], Optional[str]]:
        """Create and start an execution in a sandbox.

        Args:
            sandbox_id: Sandbox ID (which is task_id as string)
            prompt: Task prompt to execute
            timeout: Execution timeout in seconds (defaults to config)
            metadata: Optional additional metadata (should include subtask_id)

        Returns:
            Tuple of (Execution, error_message or None)
        """
        if timeout is None:
            timeout = self._config.timeout.execution_default

        # Load sandbox with health check
        sandbox = expected_runtime
        if sandbox is None:
            sandbox = await self.get_sandbox(sandbox_id, check_health=True)
        if sandbox is None:
            return None, f"Sandbox {sandbox_id} not found"

        if not sandbox.is_active():
            return (
                None,
                f"Sandbox {sandbox_id} is not active (status: {sandbox.status.value})",
            )

        # Create execution
        exec_metadata = dict(metadata or {})
        exec_metadata["timeout"] = timeout
        # Extract task_id from sandbox_id for metadata
        task_id = int(sandbox_id)
        exec_metadata["task_id"] = task_id

        # Get subtask_id from metadata (required)
        subtask_id = exec_metadata.get("subtask_id")
        if subtask_id is None:
            return None, "subtask_id is required in metadata"

        lease, error = await self._acquire_task_lifecycle_lease(sandbox_id)
        if lease is None:
            return None, error
        try:
            sandbox, error = self._refresh_sandbox_activity_locked(
                str(task_id), lease=lease, expected_runtime=sandbox, require_active=True
            )
            if sandbox is None:
                return None, error
            exec_metadata["sandbox_id"] = sandbox.sandbox_id
            exec_metadata["admitted_runtime_created_at"] = sandbox.created_at
            exec_metadata["admitted_runtime_container"] = sandbox.container_name
            exec_metadata["admission_deadline"] = (
                time.time() + EXECUTION_ADMISSION_TIMEOUT_SECONDS
            )
            execution = Execution.create(
                sandbox_id=sandbox.sandbox_id,
                prompt=prompt,
                metadata=exec_metadata,
            )
            sandbox.add_execution(execution)
            save_result = self._repository.save_execution(
                execution,
                expected_runtime=sandbox,
                lease_owner=(lease.lock_name, lease.owner_token),
            )
            if not save_result:
                return None, SandboxLifecycleUnavailable(
                    f"Could not persist sandbox {sandbox_id} execution"
                )
            # Once admission is durable, cancellation of the request cannot strand it.
            asyncio.create_task(self._run_execution(sandbox, execution, timeout))
        finally:
            await self._release_task_lifecycle_lease(lease)

        logger.info(
            f"[SandboxManager] Created execution: execution_id={execution.execution_id}, "
            f"sandbox_id={sandbox_id}, subtask_id={subtask_id}, "
            f"prompt_length={len(prompt)}, save_result={save_result}"
        )

        # Verify execution was saved
        verify_execution = self._repository.load_execution(int(sandbox_id), subtask_id)
        logger.info(
            f"[SandboxManager] Verification: loaded execution = {verify_execution is not None}, "
            f"execution_id={verify_execution.execution_id if verify_execution else 'None'}"
        )

        return execution, None

    async def _run_execution(
        self, sandbox: Sandbox, execution: Execution, timeout: int
    ) -> None:
        """Run an execution in the sandbox container.

        This method uses ExecutionRunner to send the execution request.
        The executor runs the task asynchronously and notifies completion via callback.

        Args:
            sandbox: Sandbox to run in
            execution: Execution to run
            timeout: Timeout in seconds
        """

        async def persist_status(exec: Execution) -> bool:
            for delay in (0.0, 0.2, 1.0):
                if delay:
                    await asyncio.sleep(delay)
                try:
                    return self._repository.save_execution(
                        exec, expected_runtime=sandbox, raise_on_storage_error=True
                    )
                except ExecutionStorageUnavailable:
                    continue
            raise ExecutionStorageUnavailable("Could not persist execution status")

        async def on_running(exec: Execution) -> bool:
            try:
                return await persist_status(exec)
            except ExecutionStorageUnavailable:
                exec.set_failed("Could not persist execution start")
                await on_error(exec)
                return False

        async def on_error(exec: Execution) -> None:
            try:
                await persist_status(exec)
            except ExecutionStorageUnavailable:
                logger.exception(
                    "Could not persist failed execution %s", exec.execution_id
                )

        success = await self._execution_runner.run_with_timeout(
            sandbox=sandbox,
            execution=execution,
            timeout=timeout,
            on_running=on_running,
            on_error=on_error,
        )

        if success:
            await self.refresh_sandbox_activity(
                sandbox.sandbox_id, expected_runtime=sandbox
            )
            logger.info(
                f"[SandboxManager] Execution accepted: execution_id={execution.execution_id}"
            )
        else:
            logger.info(
                f"[SandboxManager] Execution failed: execution_id={execution.execution_id}, "
                f"status={execution.status.value}, error={execution.error_message}"
            )

    async def get_execution(
        self, sandbox_id: str, subtask_id: int
    ) -> Optional[Execution]:
        """Get execution by subtask ID.

        Args:
            sandbox_id: Sandbox ID (can be task_id string or e2b_sandbox_id)
            subtask_id: Subtask ID

        Returns:
            Execution if found, None otherwise
        """
        logger.info(
            f"[SandboxManager] get_execution: sandbox_id={sandbox_id}, subtask_id={subtask_id}"
        )

        # First try direct lookup assuming sandbox_id is task_id
        try:
            task_id = int(sandbox_id)
            logger.info(f"[SandboxManager] Trying direct lookup with task_id={task_id}")
            execution = self._repository.load_execution(task_id, subtask_id)
            if execution:
                logger.info(f"[SandboxManager] Found execution by task_id={task_id}")
                return self._reconcile_pending_admission(execution)
            logger.info(
                f"[SandboxManager] No execution found for task_id={task_id}, subtask_id={subtask_id}"
            )
        except ValueError:
            # sandbox_id is not numeric, might be e2b_sandbox_id
            logger.info(
                f"[SandboxManager] sandbox_id is not numeric, trying e2b_sandbox_id lookup"
            )

        # Fallback: search by e2b_sandbox_id in metadata
        sandbox_ids = self._repository.get_active_sandbox_ids()
        logger.info(
            f"[SandboxManager] Searching in {len(sandbox_ids)} active sandboxes"
        )

        for sid in sandbox_ids:
            sandbox = self._repository.load_sandbox(sid)
            if sandbox:
                e2b_id = sandbox.metadata.get("e2b_sandbox_id")
                logger.debug(
                    f"[SandboxManager] Checking sandbox sid={sid}, e2b_sandbox_id={e2b_id}"
                )
                if e2b_id == sandbox_id:
                    # Found matching sandbox, load execution by its task_id
                    task_id = sandbox.metadata.get("task_id")
                    logger.info(
                        f"[SandboxManager] Found matching sandbox, task_id={task_id}"
                    )
                    if task_id:
                        execution = self._repository.load_execution(
                            int(task_id), subtask_id
                        )
                        return (
                            self._reconcile_pending_admission(execution, sandbox)
                            if execution
                            else None
                        )

        logger.info(
            f"[SandboxManager] No matching sandbox found for sandbox_id={sandbox_id}"
        )
        return None

    def _reconcile_pending_admission(
        self, execution: Execution, sandbox: Sandbox | None = None
    ) -> Execution:
        deadline = execution.metadata.get("admission_deadline")
        if (
            execution.status is not ExecutionStatus.PENDING
            or not isinstance(deadline, (int, float))
            or time.time() < deadline
        ):
            return execution

        if sandbox is None:
            sandbox = self._repository.load_sandbox(execution.sandbox_id)
        if (
            sandbox is None
            or sandbox.created_at
            != execution.metadata.get("admitted_runtime_created_at")
            or sandbox.container_name
            != execution.metadata.get("admitted_runtime_container")
        ):
            return execution

        failed = replace(execution)
        failed.set_failed(
            "Sandbox execution did not start before its admission deadline"
        )
        if self._repository.save_execution(
            failed, expected_runtime=sandbox, expected_status=ExecutionStatus.PENDING
        ):
            return failed
        return (
            self._repository.load_execution(
                execution.metadata["task_id"], execution.metadata["subtask_id"]
            )
            or execution
        )

    async def list_executions(
        self, sandbox_id: str
    ) -> Tuple[List[Execution], Optional[str]]:
        """List all executions in a sandbox.

        Args:
            sandbox_id: Sandbox ID (can be task_id string or e2b_sandbox_id)

        Returns:
            Tuple of (list of Executions, error_message or None)
        """
        try:
            int(sandbox_id)
        except ValueError:
            pass
        else:
            executions, error = self._repository.list_executions(sandbox_id)
            return [
                self._reconcile_pending_admission(item) for item in executions
            ], error

        # Fallback: search by e2b_sandbox_id in metadata
        sandbox_ids = self._repository.get_active_sandbox_ids()
        for sid in sandbox_ids:
            sandbox = self._repository.load_sandbox(sid)
            if sandbox and sandbox.metadata.get("e2b_sandbox_id") == sandbox_id:
                # Found matching sandbox, list executions by its task_id
                task_id = sandbox.metadata.get("task_id")
                if task_id:
                    executions, error = self._repository.list_executions(str(task_id))
                    return [
                        self._reconcile_pending_admission(item, sandbox)
                        for item in executions
                    ], error

        return [], f"Sandbox {sandbox_id} not found"

    # =========================================================================
    # Scheduled Tasks (delegated to SandboxScheduler)
    # =========================================================================

    async def start_scheduler(self) -> None:
        """Start the background task scheduler."""
        if self._scheduler is not None and self._scheduler.is_running:
            logger.warning("[SandboxManager] Scheduler is already running")
            return

        # Import here to avoid circular imports
        from executor_manager.services.sandbox.scheduler import SandboxScheduler

        self._scheduler = SandboxScheduler(self)
        await self._scheduler.start()

    async def stop_scheduler(self) -> None:
        """Stop the background task scheduler."""
        self._shutting_down = True
        if self._scheduler is not None:
            await self._scheduler.stop()
            self._scheduler = None

    # Legacy method names for backward compatibility
    async def start_gc_task(self) -> None:
        """Start background tasks. (Alias for start_scheduler)"""
        await self.start_scheduler()

    async def stop_gc_task(self) -> None:
        """Stop background tasks. (Alias for stop_scheduler)"""
        await self.stop_scheduler()

    # =========================================================================
    # Background Task Implementations (called by SandboxScheduler)
    # =========================================================================

    async def _check_heartbeats(self) -> None:
        """Check heartbeat status for all active sandboxes.

        If a sandbox has not received a heartbeat within timeout,
        mark it as failed and update execution status.

        IMPORTANT: This method uses async Redis operations to avoid blocking
        the event loop, which is critical for maintaining HTTP responsiveness.
        """
        # Use async method to avoid blocking the event loop
        task_ids = await self._repository.get_active_sandbox_ids_async()
        if not task_ids:
            return

        heartbeat_mgr = get_heartbeat_manager()
        # Grace period from environment, default 30s (container startup time)
        grace_period = int(os.getenv("HEARTBEAT_GRACE_PERIOD", "30"))

        for task_id_str in task_ids:
            try:
                # Use async method to avoid blocking the event loop
                sandbox = await self._repository.load_sandbox_async(task_id_str)
                if sandbox is None or sandbox.status != SandboxStatus.RUNNING:
                    continue
                if sandbox.metadata.get("heartbeat_monitoring") == "unavailable":
                    continue

                # Check heartbeat using async method to avoid blocking event loop
                if not await heartbeat_mgr.check_heartbeat(task_id_str):
                    # Check if sandbox has been running long enough to expect heartbeat
                    # Grace period: sandbox needs some time to start sending heartbeats
                    sandbox_age = time.time() - sandbox.created_at

                    if sandbox_age > grace_period:
                        await self._handle_heartbeat_timeout(task_id_str)

            except Exception as e:
                logger.debug(
                    f"[SandboxManager] Heartbeat check error for {task_id_str}: {e}"
                )
                continue

    async def _handle_heartbeat_timeout(self, sandbox_id: str) -> None:
        """Recheck a suspected dead sandbox under its lifecycle lease."""
        lease = await self._try_acquire_task_lifecycle_lease(sandbox_id)
        if lease is None:
            logger.debug(
                "[SandboxManager] Heartbeat cleanup skipped; lifecycle lock is busy "
                "sandbox_id=%s",
                sandbox_id,
            )
            return

        try:
            sandbox = await self._repository.load_sandbox_async(sandbox_id)
            if sandbox is None or sandbox.status != SandboxStatus.RUNNING:
                return
            if sandbox.metadata.get("heartbeat_monitoring") == "unavailable":
                logger.info(
                    "[SandboxManager] Heartbeat cleanup skipped after lifecycle "
                    "recheck; monitoring is unavailable sandbox_id=%s",
                    sandbox_id,
                )
                return

            heartbeat_mgr = get_heartbeat_manager()
            if await heartbeat_mgr.check_heartbeat(sandbox_id):
                return
            last_heartbeat = await heartbeat_mgr.get_last_heartbeat(sandbox_id)

            if sandbox.base_url and await self._check_container_health(
                sandbox.base_url
            ):
                logger.warning(
                    "[SandboxManager] Heartbeat missing but runtime health check passed; "
                    "preserving sandbox_id=%s base_url=%s",
                    sandbox_id,
                    sandbox.base_url,
                )
                return

            sandbox_age = time.time() - sandbox.created_at
            logger.warning(
                "[SandboxManager] Heartbeat timeout and runtime health check failed "
                "sandbox_id=%s age=%.1fs last_heartbeat=%s",
                sandbox_id,
                sandbox_age,
                last_heartbeat,
            )
            await self._handle_executor_dead(sandbox, lease)
        finally:
            await self._release_task_lifecycle_lease(lease)

    async def _handle_executor_dead(
        self, sandbox: Sandbox, lease: _TaskLifecycleLease
    ) -> None:
        """Preserve the failed runtime's status for polling and later GC."""
        failed = replace(sandbox)
        failed.set_failed("Sandbox crashed")
        owner = (lease.lock_name, lease.owner_token)
        if lease.lost.is_set() or not self._repository.save_sandbox(
            failed, lease_owner=owner
        ):
            return

        executions, error = self._repository.list_executions(sandbox.sandbox_id)
        if error:
            logger.warning(
                "Deferring dead sandbox cleanup until executions can be read"
            )
            return
        for execution in executions:
            status = execution.status
            if status not in (ExecutionStatus.PENDING, ExecutionStatus.RUNNING):
                continue
            admitted_at = execution.metadata.get("admitted_runtime_created_at")
            if admitted_at is not None and (
                admitted_at != sandbox.created_at
                or execution.metadata.get("admitted_runtime_container")
                != sandbox.container_name
            ):
                continue
            execution.set_failed("Sandbox crashed")
            if not self._repository.save_execution(
                execution,
                expected_runtime=sandbox,
                lease_owner=owner,
                expected_status=status,
            ):
                logger.warning(
                    "Deferring sandbox cleanup after an execution status write failed"
                )
                return
        logger.info(
            f"[SandboxManager] Marked sandbox {sandbox.sandbox_id} as failed, "
            "data preserved for client polling"
        )

        # Keep the session available for polling and later GC.
        await self._await_sandbox_deletion(
            lambda: self._delete_sandbox_container(sandbox, lease)
        )

    async def _terminate_expired_sandbox(self, task_id_str: str) -> None:
        """Serialize GC for a task even when global collector ownership changes."""
        lock_name = self._task_lifecycle_lock_name(task_id_str, "sandbox-gc-task")
        owner = await self._acquire_lifecycle_owner(lock_name, SANDBOX_GC_LOCK_TTL)
        if owner is None:
            return
        lease = _TaskLifecycleLease(lock_name=lock_name, owner_token=owner)
        lease.renew_task = asyncio.create_task(
            self._renew_task_lifecycle_lease(lease, SANDBOX_GC_LOCK_TTL)
        )
        try:
            await self._terminate_expired_sandbox_owned(task_id_str, lease)
        finally:
            await self._release_task_lifecycle_lease(lease)

    async def _terminate_expired_sandbox_owned(
        self, task_id_str: str, gc_lease: _TaskLifecycleLease
    ) -> None:
        idle_before = time.time() - self._config.timeout.redis_ttl
        sandbox = self._repository.load_sandbox(task_id_str)
        if sandbox is None:
            # The session hash may have expired before GC reached this entry
            # (Redis restart or a failed TTL extension). Delete by task-id
            # label so the Pod does not become an orphan.
            lease = await self._try_acquire_task_lifecycle_lease(task_id_str)
            if lease is None:
                return
            try:
                if (
                    not gc_lease.lost.is_set()
                    and self._repository.load_sandbox(
                        task_id_str, require_definitive_result=True
                    )
                    is None
                ):
                    await self._await_sandbox_deletion(
                        lambda: self._delete_orphaned_executor(
                            task_id_str, lease, idle_before
                        )
                    )
            except Exception as error:
                logger.warning(
                    "Could not verify expired sandbox %s: %s",
                    task_id_str,
                    type(error).__name__,
                )
            finally:
                await self._release_task_lifecycle_lease(lease)
            return

        if gc_lease.lost.is_set() or sandbox.last_activity_at > idle_before:
            return

        logger.info(
            f"[SandboxManager] Terminating expired sandbox: {sandbox.sandbox_id}, "
            f"last_activity={sandbox.last_activity_at}"
        )
        disposition: bool | _AbsentDockerRuntime | _VerifiedDockerRuntime = True
        absent_id = sandbox.metadata.get(_ABSENT_DOCKER_CONTAINER_ID)
        if (
            sandbox.cleanup_container_removed
            and _ABSENT_DOCKER_CONTAINER_ID in sandbox.metadata
        ):
            disposition = _AbsentDockerRuntime(absent_id)
        elif not sandbox.cleanup_container_removed:
            disposition = await self._await_lifecycle_operation(
                self._archive_before_terminate(sandbox)
            )
        if not disposition:
            logger.warning(
                "[SandboxManager] Deferring termination of sandbox %s because "
                "workspace archiving failed",
                sandbox.sandbox_id,
            )
            return

        if gc_lease.lost.is_set():
            return
        lease = await self._try_acquire_task_lifecycle_lease(task_id_str)
        if lease is None:
            return
        try:
            # Archiving can take minutes. Re-check activity before deleting.
            try:
                refreshed = self._repository.load_sandbox(
                    task_id_str, require_definitive_result=True
                )
                activity = self._repository.get_sandbox_activity_score(task_id_str)
            except Exception as error:
                logger.warning(
                    "Could not recheck expired sandbox %s: %s",
                    task_id_str,
                    type(error).__name__,
                )
                return
            if refreshed is None:
                # The next sweep can still find and remove the orphaned runtime.
                return
            idle_seconds = time.time() - (refreshed.last_activity_at or 0)
            if not self._same_sandbox_runtime(sandbox, refreshed):
                return
            if (
                refreshed.last_activity_at != sandbox.last_activity_at
                or idle_seconds < self._config.timeout.redis_ttl
                or (activity is not None and activity > idle_before)
            ):
                logger.info(
                    "[SandboxManager] Sandbox %s became active during archiving; "
                    "skipping termination",
                    task_id_str,
                )
                return
            archive = _SandboxArchiveOutcome.__members__.get(
                sandbox.cleanup_archive or ""
            )
            if not gc_lease.lost.is_set():
                if isinstance(disposition, _AbsentDockerRuntime):
                    await self._await_sandbox_deletion(
                        lambda: self._clear_absent_docker_session(
                            task_id_str, lease, refreshed, disposition
                        )
                    )
                else:
                    if isinstance(disposition, _VerifiedDockerRuntime):
                        assert archive is not None
                        refreshed = await asyncio.to_thread(
                            self._checkpoint_recovered_docker_archive,
                            refreshed,
                            disposition,
                            lease,
                            archive,
                            idle_before,
                        )
                        if refreshed is None or gc_lease.lost.is_set():
                            return
                    await self._terminate_sandbox_locked(
                        task_id_str, lease, refreshed, archive
                    )
        finally:
            await self._release_task_lifecycle_lease(lease)

    def _delete_orphaned_executor(
        self, task_id: str, lease: _TaskLifecycleLease, idle_before: float
    ) -> None:
        """Reconcile a runtime whose sandbox record is gone but is still tracked.

        Keep the active-set entry on failure so the next sweep can retry.
        """

        try:
            activity = self._repository.get_sandbox_activity_score(task_id)
            if activity is None or activity > idle_before:
                return
            binding = self._sandbox_cleanup_binding(int(task_id))
            executor = ExecutorDispatcher.get_executor(EXECUTOR_DISPATCHER_MODE)
            if not self._renew_deletion_lease(lease):
                return
            container_id = binding.get("container_id")
            if EXECUTOR_DISPATCHER_MODE == "docker":
                absent = (
                    self._docker_container_is_absent(executor, container_id)
                    if container_id
                    else executor.task_containers_absent(task_id)
                )
                if not absent:
                    return
                result = {"status": "not_found"}
                if container_id:
                    result["container_id"] = container_id
            else:
                result = executor.delete_executor_by_task_id(
                    task_id,
                    sandbox_only=True,
                    can_delete=lambda: self._renew_deletion_lease(lease),
                )
        except Exception as exc:
            logger.warning(
                "[SandboxManager] Failed to delete orphaned executor " "task_id=%s: %s",
                task_id,
                exc,
            )
            return

        if result is None:
            logger.warning(
                "Orphaned sandbox %s cleanup returned no runtime status", task_id
            )
            return
        status = str(result.get("status", "")).lower()
        if status in {"success", "not_found"}:
            if not self._revoke_sandbox_cleanup_binding(
                int(task_id), binding, lease, result
            ):
                logger.warning(
                    "Deferring orphan sandbox %s cleanup until credential revocation",
                    task_id,
                )
                return
            if self._repository.delete_sandbox_if_current(
                task_id, None, lease_owner=(lease.lock_name, lease.owner_token)
            ):
                logger.info(
                    "[SandboxManager] Removed orphaned executor task_id=%s status=%s",
                    task_id,
                    status,
                )
            return
        logger.warning(
            "[SandboxManager] Could not delete orphaned executor task_id=%s "
            "result=%s",
            task_id,
            result,
        )

    @staticmethod
    def _docker_container_is_absent(executor: Any, container_id: Any) -> bool:
        return (
            isinstance(container_id, str)
            and re.fullmatch(r"[0-9a-f]{64}", container_id) is not None
            and executor.get_container_status(container_id, timeout=10).get("status")
            == "not_found"
        )

    @staticmethod
    def _docker_binding_matches_session(
        sandbox: Sandbox, binding_name: Any, container_id: str
    ) -> bool:
        if not isinstance(binding_name, str) or not binding_name:
            return False
        if binding_name == sandbox.container_name:
            return True
        if sandbox.container_name != sandbox.provisional_container_name(
            sandbox.sandbox_id, sandbox.user_name
        ):
            return False
        return sandbox.status is SandboxStatus.PENDING or (
            sandbox.cleanup_container_removed
            and sandbox.metadata.get(_ABSENT_DOCKER_CONTAINER_ID) == container_id
        )

    def _clear_absent_docker_session(
        self,
        task_id: str,
        lease: _TaskLifecycleLease,
        sandbox: Sandbox,
        runtime: _AbsentDockerRuntime,
    ) -> None:
        binding = self._sandbox_cleanup_binding(int(task_id))
        if binding and (
            runtime.container_id is None
            or binding.get("container_id") != runtime.container_id
            or not self._docker_binding_matches_session(
                sandbox, binding.get("executor_name"), runtime.container_id
            )
        ):
            return
        owner = (lease.lock_name, lease.owner_token)
        if not sandbox.cleanup_container_removed:
            sandbox.set_terminating()
            sandbox.cleanup_container_removed = True
            sandbox.metadata[_ABSENT_DOCKER_CONTAINER_ID] = runtime.container_id
            # Persist absence before revoking the binding so a partial write can
            # only resume metadata cleanup, never a Docker deletion by name.
            if not self._repository.save_sandbox(sandbox, lease_owner=owner):
                return
        if self._revoke_sandbox_cleanup_binding(int(task_id), binding, lease):
            self._repository.delete_sandbox_if_current(
                task_id, sandbox, lease_owner=owner
            )

    def _probe_docker_archive_target(
        self, sandbox: Sandbox
    ) -> _AbsentDockerRuntime | bool:
        """Find a missing immutable target, or report whether deletion must wait."""
        try:
            binding = self._sandbox_cleanup_binding(int(sandbox.sandbox_id))
            executor = ExecutorDispatcher.get_executor("docker")
            if not binding:
                if executor.task_containers_absent(sandbox.sandbox_id):
                    return _AbsentDockerRuntime(None)
                return True
            container_id = binding.get("container_id")
            if (
                container_id
                and self._docker_binding_matches_session(
                    sandbox, binding.get("executor_name"), container_id
                )
                and self._docker_container_is_absent(executor, container_id)
            ):
                return _AbsentDockerRuntime(container_id)
        except Exception:
            # Redis or Docker uncertainty must never authorize deletion.
            pass
        return True

    def _recover_docker_archive_runtime(
        self,
        sandbox: Sandbox,
        expected: _VerifiedDockerRuntime | None = None,
        *,
        allow_stopped: bool = False,
    ) -> _VerifiedDockerRuntime | None:
        try:
            task_id = int(sandbox.sandbox_id)
            binding = self._sandbox_cleanup_binding(task_id)
            name, container_id = binding.get("executor_name"), binding.get(
                "container_id"
            )
            if (
                isinstance(name, str)
                and name
                and isinstance(container_id, str)
                and re.fullmatch(r"[0-9a-f]{64}", container_id)
            ):
                runtime = _VerifiedDockerRuntime(name, container_id)
                if expected is not None and runtime != expected:
                    return None
                executor = ExecutorDispatcher.get_executor("docker")
                running = executor.inspect_owned_sandbox_running(
                    task_id, name, container_id
                )
                if running is True or (allow_stopped and running is False):
                    return runtime
        except (RedisError, ValueError, OSError, subprocess.SubprocessError):
            logger.warning(
                "Could not verify Docker archive target for task %s", sandbox.sandbox_id
            )
        return None

    def _checkpoint_recovered_docker_archive(
        self,
        sandbox: Sandbox,
        runtime: _VerifiedDockerRuntime,
        lease: _TaskLifecycleLease,
        archive: _SandboxArchiveOutcome,
        idle_before: float,
    ) -> Sandbox | None:
        # The upload ran without the foreground lease. Confirm the same Docker
        # runtime still owns the scoped binding before authorizing deletion.
        if (
            lease.lost.is_set()
            or self._recover_docker_archive_runtime(
                sandbox,
                expected=runtime,
                allow_stopped=archive is _SandboxArchiveOutcome.DISABLED,
            )
            is None
        ):
            return None
        activity = self._repository.get_sandbox_activity_score(sandbox.sandbox_id)
        if activity is None or activity > idle_before:
            return None
        current = replace(
            sandbox,
            container_name=runtime.container_name,
            cleanup_archive=(
                None if archive is _SandboxArchiveOutcome.DISABLED else archive.name
            ),
            metadata={
                **sandbox.metadata,
                _ARCHIVED_DOCKER_CONTAINER_ID: runtime.container_id,
            },
        )
        current.set_terminating()
        if self._repository.save_sandbox(
            current,
            lease_owner=(lease.lock_name, lease.owner_token),
            previous_runtime=sandbox,
        ):
            return current
        return None

    async def _archive_before_terminate(
        self, sandbox: Sandbox
    ) -> bool | _AbsentDockerRuntime | _VerifiedDockerRuntime:
        """Archive the sandbox workspace so the task stays resumable.

        Expired sandboxes used to be deleted without an archive, which left the
        task bound to a missing executor and made every follow-up unrecoverable.
        Archiving is retried on each GC run; a sandbox idle far past the TTL is
        still deleted so a broken archive cannot pin Pods forever. Docker
        workspaces survive the grace period unless the runtime is absent or
        the backend explicitly disabled archiving.
        """
        idle_seconds = time.time() - (sandbox.last_activity_at or 0)
        grace_seconds = self._config.timeout.redis_ttl * 3
        if sandbox.metadata.get("task_id") is None:
            # Without a task id there is nothing to archive against; retrying
            # cannot help, so do not pin the Pod for the whole grace window.
            logger.warning(
                "[SandboxManager] Sandbox %s has no task_id; deleting without "
                "archiving",
                sandbox.sandbox_id,
            )
            return True
        runtime = None
        if (
            EXECUTOR_DISPATCHER_MODE == "docker"
            and sandbox.status is SandboxStatus.PENDING
            and sandbox.container_name
            == Sandbox.provisional_container_name(sandbox.sandbox_id, sandbox.user_name)
        ):
            runtime = await asyncio.to_thread(
                self._recover_docker_archive_runtime, sandbox, allow_stopped=True
            )
            archive = (
                await self._archive_sandbox_before_cleanup(
                    replace(sandbox, container_name=runtime.container_id)
                )
                if runtime
                else _SandboxArchiveOutcome.FAILED
            )
        else:
            archive = await self._archive_sandbox_before_cleanup(sandbox)

        if archive is _SandboxArchiveOutcome.EMPTY:
            sandbox.cleanup_archive = archive.name
            logger.info(
                "[SandboxManager] No workspace data to archive before terminating sandbox %s",
                sandbox.sandbox_id,
            )
            return runtime or True
        if archive is _SandboxArchiveOutcome.ARCHIVED:
            sandbox.cleanup_archive = archive.name
            logger.info(
                "[SandboxManager] Archived workspace before terminating sandbox %s",
                sandbox.sandbox_id,
            )
            return runtime or True
        retained = False
        if (
            EXECUTOR_DISPATCHER_MODE == "docker"
            and archive is _SandboxArchiveOutcome.FAILED
        ):
            probe = await asyncio.to_thread(self._probe_docker_archive_target, sandbox)
            if isinstance(probe, _AbsentDockerRuntime):
                return probe
            retained = probe
        if idle_seconds >= grace_seconds and not retained:
            if archive is _SandboxArchiveOutcome.DISABLED and runtime is not None:
                # Pin deletion to the verified ID without recording a backup.
                sandbox.cleanup_archive = archive.name
                return runtime
            logger.error(
                "[SandboxManager] Workspace archive failed for sandbox %s after "
                "%.0fs idle; terminating anyway to avoid pinning the Pod",
                sandbox.sandbox_id,
                idle_seconds,
            )
            return True

        # Keep the Redis session hash alive for the whole retry window;
        # otherwise it expires before the force-delete threshold and GC loses
        # the container name needed to retry the archive or delete the Pod.
        session_ttl = self._config.timeout.session_hash_ttl
        await asyncio.to_thread(
            self._repository.extend_session_hash_ttl,
            sandbox,
            int(grace_seconds + session_ttl),
        )
        return False

    async def _collect_expired_sandboxes(self) -> None:
        """Terminate expired sandboxes.

        Uses repository to efficiently find sandboxes whose last_activity_timestamp
        is older than the configured TTL.
        """
        lock_name = f"sandbox_gc:{self._repository.active_sandboxes_zset}"
        ttl_seconds = SANDBOX_GC_LOCK_TTL
        owner = await self._acquire_lifecycle_owner(lock_name, ttl_seconds)
        if owner is None:
            logger.info(
                "[SandboxManager] Sandbox GC already running on another instance, skipping"
            )
            return

        lease = _TaskLifecycleLease(lock_name=lock_name, owner_token=owner)
        lease.renew_task = asyncio.create_task(
            self._renew_task_lifecycle_lease(lease, ttl_seconds)
        )
        try:
            logger.info("[SandboxManager] Running sandbox GC...")
            expired_task_ids = await asyncio.to_thread(
                self._repository.get_expired_sandbox_ids, self._config.timeout.redis_ttl
            )

            if not expired_task_ids:
                logger.info("[SandboxManager] No expired sandboxes found")
                return

            logger.info(
                f"[SandboxManager] Found {len(expired_task_ids)} expired sandboxes to clean up"
            )

            for task_id_str in expired_task_ids:
                if lease.lost.is_set():
                    return
                try:
                    await self._terminate_expired_sandbox(task_id_str)
                except Exception as e:
                    logger.warning(
                        f"[SandboxManager] Failed to terminate expired sandbox {task_id_str}: {e}"
                    )
        finally:
            await self._release_task_lifecycle_lease(lease)


def get_sandbox_manager() -> SandboxManager:
    """Get the global SandboxManager instance.

    Returns:
        The SandboxManager singleton
    """
    return SandboxManager()
