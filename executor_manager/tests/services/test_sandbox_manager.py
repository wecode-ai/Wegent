# SPDX-FileCopyrightText: 2025 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for SandboxManager service."""

import asyncio
import copy
import json
import subprocess
import time
from threading import Event, Lock
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, call, patch

import httpx
import pytest
from pytest_mock import MockerFixture
from redis.exceptions import RedisError

from executor_manager.models.sandbox import Sandbox
from executor_manager.services.sandbox.manager import (
    SandboxManager,
    _SandboxArchiveOutcome,
    _TaskLifecycleLease,
)


class TestSandboxManager:
    """Test cases for SandboxManager class."""

    @pytest.mark.asyncio
    async def test_get_sandbox_does_not_health_check_a_replacement(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        replacement = copy.copy(sample_sandbox)
        replacement.created_at += 1
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=replacement
        )
        check = mocker.patch.object(manager._health_checker, "check_health_sync")

        result = await manager.get_sandbox("12345", expected_runtime=sample_sandbox)

        assert result is None
        check.assert_not_called()

    @pytest.fixture(autouse=True)
    def reset_singletons(self):
        """Reset singleton instances before each test."""
        from executor_manager.common.redis_factory import RedisClientFactory
        from executor_manager.common.singleton import SingletonMeta
        from executor_manager.services.heartbeat_manager import HeartbeatManager

        # Reset SingletonMeta instances
        SingletonMeta.reset_all_instances()
        RedisClientFactory.reset()
        HeartbeatManager._instance = None
        yield
        SingletonMeta.reset_all_instances()
        RedisClientFactory.reset()
        HeartbeatManager._instance = None
        # Reset global instances
        import executor_manager.services.heartbeat_manager as hm_module

        hm_module._heartbeat_manager = None

    @pytest.fixture
    def sandbox_manager_with_mock_redis(self, mocker, mock_redis_client):
        """Create SandboxManager with mocked Redis."""
        mocker.patch(
            "executor_manager.services.sandbox.manager.INTERNAL_SERVICE_TOKEN",
            "archive-test-token",
        )
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.get.side_effect = lambda key: (
            mock_redis_client.set.call_args.args[1]
            if mock_redis_client.set.called
            else None
        )
        mocker.patch(
            "executor_manager.common.redis_factory.RedisClientFactory.get_sync_client",
            return_value=mock_redis_client,
        )
        mocker.patch("redis.from_url", return_value=mock_redis_client)
        from executor_manager.services.sandbox import SandboxManager

        return SandboxManager()

    @pytest.fixture
    def sample_sandbox_redis_data(self, sample_sandbox_metadata):
        """Sample sandbox data as stored in Redis."""
        return json.dumps(
            {
                "sandbox_id": "12345",
                "container_name": "wegent-task-testuser-12345",
                "base_url": "http://localhost:10001",
                "status": "running",
                "created_at": 1704067200.0,
                "started_at": 1704067210.0,
                "shell_type": "ClaudeCode",
                "user_id": 100,
                "user_name": "testuser",
                "metadata": sample_sandbox_metadata,
            }
        )

    # ----- Singleton Tests -----

    def test_get_instance_returns_singleton(self, mocker, mock_redis_client):
        """Test singleton pattern returns same instance."""
        # Mock before any import or instantiation
        mocker.patch(
            "executor_manager.common.redis_factory.redis.from_url",
            return_value=mock_redis_client,
        )
        mocker.patch(
            "executor_manager.services.sandbox.repository.RedisClientFactory.get_sync_client",
            return_value=mock_redis_client,
        )
        from executor_manager.services.sandbox import SandboxManager

        instance1 = SandboxManager()
        instance2 = SandboxManager()

        assert instance1 is instance2

    def test_get_sandbox_manager_global_function(self, mocker, mock_redis_client):
        """Test global get_sandbox_manager function."""
        mocker.patch(
            "executor_manager.common.redis_factory.redis.from_url",
            return_value=mock_redis_client,
        )
        mocker.patch(
            "executor_manager.services.sandbox.repository.RedisClientFactory.get_sync_client",
            return_value=mock_redis_client,
        )
        from executor_manager.services.sandbox import get_sandbox_manager

        manager1 = get_sandbox_manager()
        manager2 = get_sandbox_manager()

        assert manager1 is manager2

    # ----- Initialization Tests -----

    def test_init_redis_connection_success(self, mocker, mock_redis_client):
        """Test successful Redis connection during init."""
        mocker.patch(
            "executor_manager.common.redis_factory.redis.from_url",
            return_value=mock_redis_client,
        )
        mocker.patch(
            "executor_manager.services.sandbox.repository.RedisClientFactory.get_sync_client",
            return_value=mock_redis_client,
        )
        from executor_manager.services.sandbox import SandboxManager

        manager = SandboxManager()

        assert manager._repository is not None

    def test_init_redis_connection_failure(self, mocker):
        """Test handling Redis connection failure."""
        mocker.patch(
            "executor_manager.common.redis_factory.redis.from_url",
            side_effect=Exception("Connection refused"),
        )
        mocker.patch(
            "executor_manager.services.sandbox.repository.RedisClientFactory.get_sync_client",
            return_value=None,
        )
        from executor_manager.services.sandbox import SandboxManager

        manager = SandboxManager()

        # Repository is always initialized, but Redis client may be None
        assert manager._repository is not None

    @pytest.mark.asyncio
    async def test_cleanup_stale_sandboxes_skips_recent_sandbox(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        """Test manual cleanup does not delete sandboxes under the age threshold."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.last_activity_at = time.time() - 3600
        mocker.patch.object(
            manager._repository, "get_active_sandbox_ids", return_value=["12345"]
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        terminate = mocker.patch.object(manager, "_terminate_sandbox_locked")

        result = await manager.cleanup_stale_sandboxes(inactive_hours=24)

        assert result["deleted"] == []
        assert result["skipped"][0]["reason"] == "not_stale"
        terminate.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "archive_outcome",
        [_SandboxArchiveOutcome.ARCHIVED, _SandboxArchiveOutcome.EMPTY],
    )
    async def test_cleanup_stale_sandboxes_deletes_old_sandbox(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, archive_outcome
    ):
        """Test manual cleanup deletes sandboxes beyond the age threshold."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.last_activity_at = time.time() - (25 * 3600)
        mocker.patch.object(
            manager._repository, "get_active_sandbox_ids", return_value=["12345"]
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        terminate = mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            new_callable=AsyncMock,
            return_value={"deleted": True, "redis_cleared": True},
        )

        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            return_value=archive_outcome,
        )
        result = await manager.cleanup_stale_sandboxes(inactive_hours=24)

        assert result["skipped"] == []
        assert result["deleted"][0]["sandbox_id"] == "12345"
        terminate.assert_awaited_once_with(
            "12345", mocker.ANY, sample_sandbox, archive_outcome
        )

    @pytest.mark.asyncio
    async def test_cleanup_stale_sandboxes_archives_before_delete(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        """Test stale sandbox cleanup archives task files before termination."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.last_activity_at = time.time() - (25 * 3600)
        mocker.patch.object(
            manager._repository, "get_active_sandbox_ids", return_value=["12345"]
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        archive = mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            new_callable=AsyncMock,
            return_value=_SandboxArchiveOutcome.ARCHIVED,
        )
        mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            new_callable=AsyncMock,
            return_value={"deleted": True, "redis_cleared": True},
        )

        result = await manager.cleanup_stale_sandboxes(inactive_hours=24)

        assert result["deleted"][0]["sandbox_id"] == "12345"
        archive.assert_awaited_once_with(sample_sandbox)

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("change", "reason"),
        [
            ("renewed", "not_stale"),
            ("replaced", "sandbox_replaced"),
            ("removed", "sandbox_not_found"),
        ],
    )
    async def test_cleanup_rechecks_stale_sandbox_after_empty_archive(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, change, reason
    ):
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.last_activity_at = time.time() - 25 * 3600
        current = sample_sandbox

        async def archive(_sandbox):
            nonlocal current
            if change == "removed":
                current = None
            else:
                current = copy.copy(sample_sandbox)
                if change == "renewed":
                    current.extend_timeout(3600)
                else:
                    current.created_at += 1
            return _SandboxArchiveOutcome.EMPTY

        mocker.patch.object(
            manager._repository, "get_active_sandbox_ids", return_value=["12345"]
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", side_effect=lambda _: current
        )
        mocker.patch.object(
            manager, "_archive_sandbox_before_cleanup", side_effect=archive
        )
        terminate = mocker.patch.object(
            manager, "_terminate_sandbox_locked", return_value=(True, "terminated")
        )

        result = await manager.cleanup_stale_sandboxes(inactive_hours=24)

        assert result["deleted"] == []
        assert result["failed"] == []
        assert result["skipped"][0]["reason"] == reason
        terminate.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_cleanup_stale_sandboxes_keeps_runtime_when_archive_fails(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        """Test archive failure preserves the only copy of runtime state."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.last_activity_at = time.time() - (25 * 3600)
        mocker.patch.object(
            manager._repository, "get_active_sandbox_ids", return_value=["12345"]
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            new_callable=AsyncMock,
            return_value=_SandboxArchiveOutcome.FAILED,
        )
        terminate = mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            new_callable=AsyncMock,
            return_value={"deleted": True},
        )

        result = await manager.cleanup_stale_sandboxes(inactive_hours=24)

        assert result["deleted"] == []
        assert result["failed"][0]["reason"] == "archive_failed"
        terminate.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("cancel_twice", [False, True])
    async def test_keep_alive_cannot_renew_a_sandbox_during_stale_deletion(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, cancel_twice
    ):
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.last_activity_at = time.time() - 25 * 3600
        current = sample_sandbox
        mutex = Lock()
        loop = asyncio.get_running_loop()
        deleting = asyncio.Event()
        renewal_waiting = asyncio.Event()
        release_delete = Event()

        def acquire(name, _ttl):
            assert name == "task-lifecycle:12345"
            if mutex.acquire(blocking=False):
                return "owner"
            loop.call_soon_threadsafe(renewal_waiting.set)
            return None

        def save(sandbox, **kwargs):
            nonlocal current
            current = copy.copy(sandbox)
            return True

        def delete_record(_sandbox_id, _expected_runtime, *, lease_owner):
            nonlocal current
            current = None
            return True

        def delete_container(_sandbox, _lease):
            loop.call_soon_threadsafe(deleting.set)
            assert release_delete.wait(3)
            return True

        mocker.patch.object(
            manager._lifecycle_lock, "acquire_owned", side_effect=acquire
        )
        mocker.patch.object(
            manager._lifecycle_lock,
            "release_owned",
            side_effect=lambda *_: mutex.release(),
        )
        mocker.patch.object(
            manager._repository, "get_active_sandbox_ids", return_value=["12345"]
        )
        mocker.patch.object(
            manager._repository,
            "load_sandbox",
            side_effect=lambda _key, **_kwargs: copy.copy(current),
        )
        save_sandbox = mocker.patch.object(
            manager._repository, "save_sandbox", side_effect=save
        )
        mocker.patch.object(
            manager._repository, "delete_sandbox_if_current", side_effect=delete_record
        )
        mocker.patch.object(
            manager, "_delete_sandbox_container", side_effect=delete_container
        )
        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            return_value=_SandboxArchiveOutcome.EMPTY,
        )

        cleanup = asyncio.create_task(
            manager.terminate_sandbox("12345")
            if cancel_twice
            else manager.cleanup_stale_sandboxes()
        )
        try:
            await asyncio.wait_for(deleting.wait(), timeout=2)
            keep_alive = asyncio.create_task(manager.keep_alive("012345"))
            await asyncio.wait_for(renewal_waiting.wait(), timeout=2)
            assert not keep_alive.done()
            if cancel_twice:
                for _ in range(2):
                    cleanup.cancel()
                    await asyncio.sleep(0)
                    assert not cleanup.done()
                    assert not keep_alive.done()
        finally:
            release_delete.set()

        if cancel_twice:
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(cleanup, timeout=2)
        else:
            result = await asyncio.wait_for(cleanup, timeout=2)
            assert result["deleted"][0]["sandbox_id"] == "12345"
        renewed, error = await asyncio.wait_for(keep_alive, timeout=2)
        assert renewed is None
        assert error == "Sandbox 12345 not found"
        assert save_sandbox.call_count == 2

    # ----- create_sandbox Tests -----

    @pytest.mark.asyncio
    async def test_create_sandbox_invalid_shell_type(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """Test sandbox creation with invalid shell_type fails during container startup."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None  # No existing sandbox

        # Mock executor to simulate container creation success but health check failure
        # This simulates an invalid shell_type where the container starts but executor fails to initialize
        mock_executor = mocker.MagicMock()
        mock_executor.submit_executor.return_value = {
            "status": "success",
            "executor_name": "test-executor-invalid",
        }

        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )

        # Mock _wait_for_container_ready to return None immediately (simulating readiness failure)
        # This avoids the 30-second wait from max_retries=30 with interval=1s
        mocker.patch.object(
            manager,
            "_wait_for_container_ready",
            return_value=None,
        )

        sandbox, error = await manager.create_sandbox(
            shell_type="InvalidType",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 12345},
        )

        # Sandbox is created but fails during container startup/health check
        assert sandbox is not None
        assert sandbox.shell_type == "InvalidType"
        # Container fails to become ready with invalid shell type
        assert error is not None
        assert "failed to become ready" in error

    @pytest.mark.asyncio
    async def test_create_sandbox_reuses_existing(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        mocker,
        sample_sandbox_redis_data,
    ):
        """Test reuses existing active sandbox for same task_id."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data

        # Mock health checker
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        ensure_workspace = mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value=None,
        )

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 12345},
        )

        assert error is None
        assert sandbox is not None
        assert sandbox.sandbox_id == "12345"
        ensure_workspace.assert_awaited_once_with(sandbox)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("failure_stage", ["workspace", "skills", "save"])
    async def test_create_sandbox_cannot_report_reuse_after_losing_ownership_or_storage(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, failure_stage
    ):
        manager = sandbox_manager_with_mock_redis
        lease = SimpleNamespace(
            lock_name="task-lifecycle:12345", owner_token="owner", lost=asyncio.Event()
        )
        mocker.patch.object(
            manager, "_acquire_task_lifecycle_lease", return_value=(lease, None)
        )
        mocker.patch.object(manager, "_release_task_lifecycle_lease")
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        save = mocker.patch.object(
            manager._repository, "save_sandbox", return_value=False
        )

        async def prepare_workspace(sandbox):
            if failure_stage == "workspace":
                lease.lost.set()

        async def prepare_skills(_sandbox, _url, _activation_metadata):
            if failure_stage == "skills":
                lease.lost.set()

        mocker.patch.object(
            manager, "_ensure_sandbox_workspace", side_effect=prepare_workspace
        )
        skills = mocker.patch.object(
            manager, "_prepare_sandbox_skills", side_effect=prepare_skills
        )

        _, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 12345},
        )

        assert error is not None and "retry the request" in error
        assert save.call_count == int(failure_stage == "save")
        assert skills.await_count == int(failure_stage != "workspace")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("storage_failure", ["read", "write"])
    async def test_create_sandbox_does_not_start_when_session_storage_fails(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        mocker,
        storage_failure,
    ):
        manager = sandbox_manager_with_mock_redis
        if storage_failure == "read":
            mock_redis_client.hget.side_effect = OSError("Redis unavailable")
        else:
            from executor_manager.services.sandbox.repository import (
                _SAVE_SANDBOX_WHILE_OWNED,
            )

            def fail_reservation(script, *_args):
                if script == _SAVE_SANDBOX_WHILE_OWNED:
                    raise OSError("Redis unavailable")
                return 1

            mock_redis_client.eval.side_effect = fail_reservation
        start = mocker.patch.object(manager, "_start_sandbox_container")

        _, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 12345},
        )

        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        assert isinstance(error, SandboxLifecycleUnavailable)
        start.assert_not_awaited()
        if storage_failure == "read":
            mock_redis_client.hset.assert_not_called()

    @pytest.mark.asyncio
    async def test_create_sandbox_container_start_failure(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """Test handling container start failure."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None  # No existing sandbox

        # Mock _start_sandbox_container to return error
        mocker.patch.object(
            manager,
            "_start_sandbox_container",
            new_callable=AsyncMock,
            return_value="Container creation failed",
        )

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 99999},
        )

        assert error == "Container creation failed"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("skill_error", [None, "Skill sync failed"])
    async def test_create_sandbox_initializes_workspace_before_restoring_archive(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker, skill_error
    ):
        """Test workspace initialization happens before archive restoration."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None
        call_order = []

        async def start_container(
            sandbox: Sandbox,
            *,
            lease: _TaskLifecycleLease | None = None,
            reservation: Sandbox | None = None,
        ) -> str | None:
            sandbox.set_running("http://sandbox.example:8080")
            return skill_error

        mocker.patch.object(
            manager,
            "_start_sandbox_container",
            new_callable=AsyncMock,
            side_effect=start_container,
        )
        ensure_workspace = mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            side_effect=lambda sandbox: call_order.append("ensure"),
        )
        restore = mocker.patch.object(
            manager,
            "_restore_sandbox_after_create",
            new_callable=AsyncMock,
            side_effect=lambda sandbox: call_order.append("restore") or True,
        )

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 99999},
        )

        assert error == skill_error
        assert sandbox.base_url == "http://sandbox.example:8080"
        ensure_workspace.assert_awaited_once_with(sandbox)
        restore.assert_awaited_once_with(sandbox)
        assert call_order == ["ensure", "restore"]

    @pytest.mark.asyncio
    async def test_create_sandbox_fails_when_workspace_initialization_fails(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """Test a sandbox is not returned as ready without its task workspace."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        async def start_container(
            sandbox: Sandbox,
            *,
            lease: _TaskLifecycleLease | None = None,
            reservation: Sandbox | None = None,
        ) -> str | None:
            sandbox.set_running("http://sandbox.example:8080")

        mocker.patch.object(
            manager,
            "_start_sandbox_container",
            new_callable=AsyncMock,
            side_effect=start_container,
        )
        mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value="Workspace initialization failed",
        )
        restore = mocker.patch.object(
            manager,
            "_restore_sandbox_after_create",
            new_callable=AsyncMock,
        )

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 99999},
        )

        assert error == "Workspace initialization failed"
        assert sandbox.error_message == error
        assert sandbox.base_url is None
        restore.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("skill_error", [None, "Skill sync failed"])
    async def test_create_sandbox_handles_failed_archive_restore(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker, skill_error
    ):
        """Preserve best effort for a usable activation and retry a failed one."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        async def start_container(
            sandbox: Sandbox,
            *,
            lease: _TaskLifecycleLease | None = None,
            reservation: Sandbox | None = None,
        ) -> str | None:
            sandbox.set_running("http://sandbox.example:8080")
            return skill_error

        mocker.patch.object(
            manager,
            "_start_sandbox_container",
            new_callable=AsyncMock,
            side_effect=start_container,
        )
        mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value=None,
        )
        restore = mocker.patch.object(
            manager,
            "_restore_sandbox_after_create",
            new_callable=AsyncMock,
            return_value=False,
        )

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 99999},
        )

        assert error == skill_error
        if skill_error:
            assert sandbox.status is SandboxStatus.FAILED
            assert sandbox.base_url is None
            callback = mocker.patch.object(manager, "_post_workspace_archive_callback")
            result = await manager._archive_sandbox_before_cleanup(sandbox)
            assert result.name == "EMPTY"
            callback.assert_not_awaited()
        else:
            assert sandbox.status is SandboxStatus.RUNNING
        assert sandbox.error_message == skill_error
        restore.assert_awaited_once_with(sandbox)

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "workspace_error", [None, "Workspace initialization failed"]
    )
    async def test_create_sandbox_retries_restore_until_acknowledged(
        self, sandbox_manager_with_mock_redis, mocker, workspace_error
    ):
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        load = mocker.patch.object(
            manager._repository, "load_sandbox", return_value=None
        )
        errors = iter(["Skill sync failed", None, None])
        container_running = False
        runtime_names = []

        async def start_container(
            sandbox: Sandbox,
            *,
            lease: _TaskLifecycleLease | None = None,
            reservation: Sandbox | None = None,
        ) -> str | None:
            nonlocal container_running
            assert not container_running
            container_running = True
            runtime_names.append(sandbox.container_name)
            sandbox.set_running("http://sandbox.example:8080")
            return next(errors)

        def remove_container(sandbox, lease):
            nonlocal container_running
            assert container_running
            container_running = False
            return True

        mocker.patch.object(
            manager, "_start_sandbox_container", side_effect=start_container
        )
        mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            side_effect=[workspace_error, None, None],
        )
        mocker.patch.object(
            manager, "_delete_sandbox_container", side_effect=remove_container
        )
        mocker.patch.object(
            manager,
            "_restore_sandbox_after_create",
            side_effect=[False, True] if workspace_error else [False, False, True],
        )

        for expected_error in (
            workspace_error or "Skill sync failed",
            "Workspace archive could not be restored",
            None,
        ):
            sandbox, error = await manager.create_sandbox(
                shell_type="ClaudeCode",
                user_id=100,
                user_name="testuser",
                metadata={"task_id": 99999},
            )
            assert error == expected_error
            assert sandbox.status is (
                SandboxStatus.FAILED if error else SandboxStatus.RUNNING
            )
            assert bool(sandbox.metadata.get("workspace_restore_pending")) is bool(
                error
            )
            load.return_value = sandbox
        assert len(set(runtime_names)) == len(runtime_names)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("retryable", [False, True])
    async def test_restore_retry_prepares_its_reserved_runtime_name(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, retryable
    ):
        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.metadata["workspace_restore_pending"] = True
        executor = mocker.Mock()
        if retryable:
            executor.submit_executor.return_value = {
                "status": "failed",
                "retryable": True,
                "error_msg": "Retry sandbox activation",
            }
        else:
            executor.submit_executor.return_value = {
                "status": "success",
                "executor_name": sample_sandbox.container_name,
            }
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=executor,
        )
        wait_ready = mocker.patch.object(
            manager,
            "_wait_for_container_ready",
            return_value="http://sandbox.example:8080",
        )
        mocker.patch.object(manager._runtime_binder, "bind")
        mocker.patch.object(manager._skill_synchronizer, "sync")

        error = await manager._start_sandbox_container(sample_sandbox)
        if retryable:
            assert isinstance(error, SandboxLifecycleUnavailable)
            assert error == "Retry sandbox activation"
            wait_ready.assert_not_called()
        else:
            assert error is None
        task = executor.submit_executor.call_args.args[0]
        assert task["executor_name"] == sample_sandbox.container_name
        assert task["prepare_only"] is True
        assert task["task_id"] == sample_sandbox.metadata["task_id"]

    @pytest.mark.asyncio
    async def test_restore_reservation_keeps_runtime_identity_after_lease_loss(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        from executor_manager.models.sandbox import SandboxStatus
        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None
        saved = []
        lifecycle = None

        def save(sandbox, **kwargs):
            if saved:
                assert (
                    kwargs["previous_runtime"].container_name
                    == saved[-1].container_name
                )
            saved.append(copy.deepcopy(sandbox))
            return True

        async def start(
            sandbox: Sandbox,
            *,
            lease: _TaskLifecycleLease | None = None,
            reservation: Sandbox | None = None,
        ) -> str | None:
            nonlocal lifecycle
            lifecycle = lease
            sandbox.container_name = "actual-runtime-name"
            sandbox.set_running("http://sandbox.example:8080")
            return "Skill sync failed"

        async def restore(sandbox):
            assert (
                saved[-1].container_name
                == sandbox.container_name
                == "actual-runtime-name"
            )
            assert saved[-1].metadata["workspace_restore_pending"] is True
            assert saved[-1].status is SandboxStatus.PENDING
            assert saved[-1].base_url is None
            lifecycle.lost.set()
            return False

        mocker.patch.object(manager._repository, "save_sandbox", side_effect=save)
        mocker.patch.object(manager, "_start_sandbox_container", side_effect=start)
        mocker.patch.object(manager, "_ensure_sandbox_workspace", return_value=None)
        mocker.patch.object(
            manager, "_restore_sandbox_after_create", side_effect=restore
        )

        _, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 99999},
        )

        assert isinstance(error, SandboxLifecycleUnavailable)
        assert len(saved) == 2
        assert saved[-1].container_name == "actual-runtime-name"

    @pytest.mark.asyncio
    async def test_concurrent_activation_does_not_wait_for_workspace_restore(
        self, sandbox_manager_with_mock_redis, mocker
    ):
        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        load = mocker.patch.object(
            manager._repository, "load_sandbox", return_value=None
        )
        pending = mocker.patch.object(manager._repository, "load_sandbox_async")
        entered = asyncio.Event()
        unblock = asyncio.Event()

        def save(sandbox, **kwargs):
            load.return_value = pending.return_value = copy.deepcopy(sandbox)
            return True

        async def start(sandbox, **kwargs):
            sandbox.set_running("http://sandbox.example:8080")
            return "Skill sync failed"

        async def restore(sandbox):
            entered.set()
            await unblock.wait()
            return True

        mocker.patch.object(manager._repository, "save_sandbox", side_effect=save)
        started = mocker.patch.object(
            manager, "_start_sandbox_container", side_effect=start
        )
        mocker.patch.object(manager, "_ensure_sandbox_workspace", return_value=None)
        mocker.patch.object(
            manager, "_restore_sandbox_after_create", side_effect=restore
        )
        activate = dict(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 99999},
        )
        first = asyncio.create_task(manager.create_sandbox(**activate))
        try:
            await asyncio.wait_for(entered.wait(), timeout=2)
            _, local_error = await asyncio.wait_for(
                manager.create_sandbox(**activate), timeout=2
            )
            assert isinstance(local_error, SandboxLifecycleUnavailable)
            mocker.patch.object(manager, "_acquire_lifecycle_owner", return_value=None)
            _, remote_error = await asyncio.wait_for(
                manager._acquire_task_lifecycle_lease("99999", activation=True),
                timeout=2,
            )
            assert isinstance(remote_error, SandboxLifecycleUnavailable)
            assert "restore is in progress" in local_error
            assert remote_error == local_error
            started.assert_awaited_once()
        finally:
            unblock.set()
            await asyncio.wait_for(first, timeout=2)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("cancel_after_acquire", [False, True])
    async def test_cancelled_activation_leaves_local_lock_available(
        self, sandbox_manager_with_mock_redis, cancel_after_acquire
    ):
        entered = asyncio.Event()

        class ActivationLock(asyncio.Lock):
            async def acquire(self) -> bool:
                entered.set()
                acquired = await super().acquire()
                if cancel_after_acquire:
                    activation.cancel()
                return acquired

        lock = ActivationLock()
        if not cancel_after_acquire:
            await asyncio.Lock.acquire(lock)

        manager = sandbox_manager_with_mock_redis
        activation = asyncio.create_task(
            manager._acquire_local_activation("12345", lock)
        )
        await asyncio.wait_for(entered.wait(), timeout=2)
        if not cancel_after_acquire:
            activation.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(activation, timeout=2)

        if not cancel_after_acquire:
            assert lock.locked()
            lock.release()
        assert not lock.locked()
        assert await asyncio.wait_for(asyncio.Lock.acquire(lock), timeout=2)
        lock.release()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("receipt", "accepted"),
        [
            ({}, False),
            ({"success": "true"}, False),
            ({"success": True, "skipped": False}, True),
            ({"success": True, "skipped": True}, True),
        ],
    )
    async def test_restore_after_create_requires_explicit_acknowledgment(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, receipt, accepted
    ):
        manager = sandbox_manager_with_mock_redis
        mocker.patch.object(
            manager, "_post_workspace_archive_callback", return_value=receipt
        )

        assert await manager._restore_sandbox_after_create(sample_sandbox) is accepted

    @pytest.mark.asyncio
    @pytest.mark.parametrize("status", [200, 401])
    async def test_restore_authenticates_backend_callback(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        httpx_mock,
        mocker,
        status,
    ):
        manager = sandbox_manager_with_mock_redis
        mocker.patch(
            "executor_manager.services.sandbox.manager.TASK_API_DOMAIN",
            "http://backend",
        )
        httpx_mock.add_response(
            method="POST",
            url="http://backend/api/internal/workspace-archives/12345/restore-sandbox",
            match_headers={"Authorization": "Bearer archive-test-token"},
            status_code=status,
            json={"success": True} if status == 200 else {"detail": "Unauthorized"},
        )
        restored = await manager._restore_sandbox_after_create(sample_sandbox)
        assert restored is (status == 200)

    @pytest.mark.asyncio
    async def test_missing_token_prevents_anonymous_callbacks(
        self, sandbox_manager_with_mock_redis, sample_sandbox, httpx_mock, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        mocker.patch(
            "executor_manager.services.sandbox.manager.INTERNAL_SERVICE_TOKEN", ""
        )
        assert not await manager._restore_sandbox_after_create(sample_sandbox)
        assert (
            await manager._archive_sandbox_before_cleanup(sample_sandbox)
            is _SandboxArchiveOutcome.FAILED
        )
        assert not httpx_mock.get_requests()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("prepare_status", [200, 404, 403, 500])
    async def test_ensure_workspace_negotiates_only_missing_legacy_protocol(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mock_httpx_async_client,
        mocker,
        prepare_status,
    ):
        manager = sandbox_manager_with_mock_redis
        url = "http://localhost:10001/api/runtime/prepare"
        first = httpx.Response(
            prepare_status,
            request=httpx.Request("POST", url),
            json={
                "home_path": "/synthetic/home",
                "workspace_path": "/synthetic/workspace/12345",
                "executor_home": "/synthetic/executor",
                "workbench_home": "/synthetic/workbench",
            },
        )
        mkdir = "http://localhost:10001/filesystem.Filesystem/MakeDir"
        existing = httpx.Response(409, request=httpx.Request("POST", mkdir))
        created = httpx.Response(200, request=httpx.Request("POST", mkdir))
        mock_httpx_async_client.post.side_effect = [first, existing, created]
        mocker.patch(
            "executor_manager.services.sandbox.manager.httpx.AsyncClient",
            return_value=mock_httpx_async_client,
        )
        error = await manager._ensure_sandbox_workspace(sample_sandbox)
        calls = [call(url, json={"task_id": 12345})]
        if prepare_status == 404:
            calls += [
                call(
                    mkdir,
                    json={"path": path},
                    headers={"Content-Type": "application/json"},
                )
                for path in ("/home/user", "/workspace/12345")
            ]
        assert mock_httpx_async_client.post.await_args_list == calls
        assert (error is None) == (prepare_status in (200, 404))

    @pytest.mark.asyncio
    @pytest.mark.parametrize("cancel_first", [False, True])
    async def test_create_sandbox_serializes_concurrent_requests_for_same_task(
        self, sandbox_manager_with_mock_redis, mocker, cancel_first
    ):
        """Equivalent numeric task IDs reuse one container startup."""
        manager = sandbox_manager_with_mock_redis
        saved_sandboxes = {}

        def load_sandbox(sandbox_id, *, require_definitive_result=False):
            return saved_sandboxes.get(str(sandbox_id))

        def save_sandbox(
            sandbox: Sandbox,
            *,
            lease_owner: tuple[str, str] | None = None,
            **kwargs: Any,
        ) -> bool:
            if lease_owner is not None:
                assert lease_owner[0] == "task-lifecycle:12345"
            saved_sandboxes[sandbox.sandbox_id] = sandbox
            return True

        start_count = 0
        start_entered = asyncio.Event()
        release_start = asyncio.Event()

        async def start_sandbox(
            sandbox: Sandbox,
            *,
            lease: _TaskLifecycleLease | None = None,
            reservation: Sandbox | None = None,
        ) -> str | None:
            nonlocal start_count
            start_count += 1
            start_entered.set()
            await release_start.wait()
            sandbox.container_name = "wegent-task-testuser-12345"
            sandbox.set_running("http://localhost:10001")
            return None

        mocker.patch.object(
            manager._repository, "load_sandbox", side_effect=load_sandbox
        )
        mocker.patch.object(
            manager._repository, "save_sandbox", side_effect=save_sandbox
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        mocker.patch.object(
            manager,
            "_start_sandbox_container",
            new_callable=AsyncMock,
            side_effect=start_sandbox,
        )
        mocker.patch.object(
            manager,
            "_restore_sandbox_after_create",
            new_callable=AsyncMock,
            return_value=True,
        )
        mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value=None,
        )

        metadata = {"task_id": "00012345"}
        first_create = asyncio.create_task(
            manager.create_sandbox(
                shell_type="ClaudeCode",
                user_id=100,
                user_name="testuser",
                metadata=metadata,
            )
        )
        await start_entered.wait()
        release = mocker.spy(manager, "_release_task_lifecycle_lease")
        if cancel_first:
            first_create.cancel()
            await asyncio.sleep(0)
            first_create.cancel()
            await asyncio.sleep(0)
            release.assert_not_awaited()
        second_create = asyncio.create_task(
            manager.create_sandbox(
                shell_type="ClaudeCode",
                user_id=100,
                user_name="testuser",
                metadata={"task_id": 12345},
            )
        )
        await asyncio.sleep(0)
        release_start.set()

        results = await asyncio.gather(
            first_create, second_create, return_exceptions=True
        )

        assert start_count == 1
        if cancel_first:
            assert isinstance(results[0], asyncio.CancelledError)
        else:
            assert results[0][1] is None
            assert results[0][0] is results[1][0]
        assert results[1][1] is None
        assert results[1][0].base_url == "http://localhost:10001"
        assert list(saved_sandboxes) == ["12345"]
        assert metadata["task_id"] == "00012345"

    @pytest.mark.asyncio
    async def test_cancelled_create_keeps_lifecycle_lease_until_start_finishes(
        self, sandbox_manager_with_mock_redis, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        lease = SimpleNamespace(
            lock_name="task-lifecycle:12345", owner_token="owner", lost=asyncio.Event()
        )
        mocker.patch.object(
            manager, "_acquire_task_lifecycle_lease", return_value=(lease, None)
        )
        release = mocker.patch.object(manager, "_release_task_lifecycle_lease")
        started = asyncio.Event()
        finish = asyncio.Event()

        async def start_container(
            sandbox: Sandbox,
            *,
            lease: _TaskLifecycleLease | None = None,
            reservation: Sandbox | None = None,
        ) -> str | None:
            started.set()
            await finish.wait()
            return "Container unavailable"

        mocker.patch.object(
            manager, "_start_sandbox_container", side_effect=start_container
        )
        creation = asyncio.create_task(
            manager.create_sandbox(
                shell_type="ClaudeCode",
                user_id=100,
                user_name="testuser",
                metadata={"task_id": 12345},
            )
        )
        await asyncio.wait_for(started.wait(), timeout=1)
        creation.cancel()
        await asyncio.sleep(0)
        creation.cancel()
        await asyncio.sleep(0)
        release.assert_not_awaited()

        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(creation, timeout=1)
        release.assert_awaited_once_with(lease)

    # ----- _build_sandbox_task Tests -----

    def test_build_sandbox_task_basic(
        self, sandbox_manager_with_mock_redis, sample_sandbox
    ):
        """Test building sandbox task structure."""
        manager = sandbox_manager_with_mock_redis

        task = manager._build_sandbox_task(sample_sandbox)

        assert task["type"] == "sandbox"
        assert task["task_id"] == 12345
        assert task["bot"][0]["shell_type"] == "claudecode"
        assert task["user"]["id"] == 100
        assert task["user"]["name"] == "testuser"

    def test_build_sandbox_task_with_workspace(
        self, sandbox_manager_with_mock_redis, sample_sandbox
    ):
        """Test building task with workspace_ref."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.metadata["workspace_ref"] = "workspace-xyz"

        task = manager._build_sandbox_task(sample_sandbox)

        assert task["workspace_ref"] == "workspace-xyz"

    def test_build_sandbox_task_propagates_skill_identity_token(
        self, sandbox_manager_with_mock_redis, sample_sandbox
    ):
        """Test building task forwards skill identity token for container env injection."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.metadata["skill_identity_token"] = "skill-jwt"

        task = manager._build_sandbox_task(sample_sandbox)

        assert task["skill_identity_token"] == "skill-jwt"

    def test_build_sandbox_task_propagates_skip_git_clone(
        self, sandbox_manager_with_mock_redis, sample_sandbox
    ):
        """Test building task forwards skip_git_clone for recovery restores."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.metadata["skip_git_clone"] = True

        task = manager._build_sandbox_task(sample_sandbox)

        assert task["skip_git_clone"] is True

    def test_build_sandbox_task_populates_resolved_skills(
        self, sandbox_manager_with_mock_redis, sample_sandbox
    ):
        """Sandbox task should carry every field required by Skill deployment."""
        from executor_manager.services.sandbox.skill_sync import ResolvedTaskSkills

        manager = sandbox_manager_with_mock_redis
        resolved = ResolvedTaskSkills(
            team_namespace="team-a",
            skills=["abtest-file-analyzer", "sandbox"],
            preload_skills=["sandbox"],
            skill_refs={
                "abtest-file-analyzer": {
                    "skill_id": 237510,
                    "namespace": "default",
                }
            },
            preload_skill_refs={"sandbox": {"skill_id": 1, "namespace": "default"}},
            required_skills=["abtest-file-analyzer"],
        )

        task = manager._build_sandbox_task(sample_sandbox, resolved)

        assert task["team_namespace"] == "team-a"
        assert task["skill_names"] == ["abtest-file-analyzer", "sandbox"]
        assert task["preload_skills"] == ["sandbox"]
        assert task["required_skills"] == ["abtest-file-analyzer"]
        assert task["bot"][0]["skills"] == ["abtest-file-analyzer", "sandbox"]
        assert task["bot"][0]["skill_refs"] == resolved.skill_refs

    @pytest.mark.asyncio
    @pytest.mark.parametrize("storage_failure", [None, "session", "identity", "skills"])
    async def test_cold_sandbox_confirms_running_and_skill_state(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, storage_failure
    ):
        """Report successful startup only after saving its runtime and skills."""
        from executor_manager.models.sandbox import SandboxStatus
        from executor_manager.services.sandbox.skill_sync import ResolvedTaskSkills

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.status = SandboxStatus.PENDING
        sample_sandbox.base_url = None
        sample_sandbox.metadata["auth_token"] = "task-jwt"
        resolved = ResolvedTaskSkills(
            skills=["abtest-file-analyzer"],
            required_skills=["abtest-file-analyzer"],
        )
        mocker.patch.object(
            manager._skill_synchronizer,
            "resolve",
            new_callable=AsyncMock,
            return_value=resolved,
        )

        async def sync_before_running(base_url, task, task_skills):
            assert sample_sandbox.status == SandboxStatus.RUNNING
            assert task["required_skills"] == ["abtest-file-analyzer"]
            assert task_skills is resolved
            return {"success": True}

        sync = mocker.patch.object(
            manager._skill_synchronizer,
            "sync",
            new_callable=AsyncMock,
            side_effect=sync_before_running,
        )
        executor = mocker.MagicMock()
        executor.submit_executor.return_value = {
            "status": "success",
            "executor_name": "cold-sandbox",
        }
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=executor,
        )
        writes = []

        def save_state(sandbox, **kwargs):
            writes.append((sandbox.status, sandbox.container_name))
            index = {"session": 1, "identity": 2, "skills": 3}.get(storage_failure)
            return len(writes) != index

        async def wait_for_ready(executor, container_name):
            assert writes[-1] == (SandboxStatus.PENDING, container_name)
            assert container_name == "cold-sandbox"
            return "http://sandbox:8080"

        wait_ready = mocker.patch.object(
            manager,
            "_wait_for_container_ready",
            side_effect=wait_for_ready,
        )

        async def bind_before_running(base_url, sandbox_id):
            assert sample_sandbox.status == SandboxStatus.PENDING
            assert sample_sandbox.base_url is None
            assert base_url == "http://sandbox:8080"
            assert sandbox_id == sample_sandbox.sandbox_id

        bind = mocker.patch.object(
            manager._runtime_binder,
            "bind",
            new_callable=AsyncMock,
            side_effect=bind_before_running,
        )
        save = mocker.patch.object(
            manager._repository,
            "save_sandbox",
            side_effect=save_state,
        )
        mocker.patch(
            "executor_manager.services.sandbox.manager.Sandbox.create",
            return_value=sample_sandbox,
        )
        mocker.patch.object(manager._lifecycle_lock, "renew_owned", return_value=True)
        mocker.patch.object(manager, "_ensure_sandbox_workspace", return_value=None)
        mocker.patch.object(manager, "_restore_sandbox_after_create")

        _, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 12345},
        )

        if storage_failure == "session":
            assert error and "Could not publish sandbox" in error
            bind.assert_not_awaited()
            sync.assert_not_awaited()
            executor.submit_executor.assert_not_called()
            return
        assert writes[1] == (SandboxStatus.PENDING, "cold-sandbox")
        if storage_failure == "identity":
            assert error
            wait_ready.assert_not_awaited()
            bind.assert_not_awaited()
            sync.assert_not_awaited()
            return
        wait_ready.assert_awaited_once()
        assert sample_sandbox.status == SandboxStatus.RUNNING
        assert sample_sandbox.metadata["heartbeat_monitoring"] == "active"
        bind.assert_awaited_once_with("http://sandbox:8080", sample_sandbox.sandbox_id)

        assert bool(error) == (storage_failure == "skills")
        assert save.call_args.kwargs["previous_runtime"].sandbox_id == "12345"
        assert sample_sandbox.metadata["skill_sync_status"] == "ready"
        assert (
            sample_sandbox.metadata["synced_skill_fingerprint"] == resolved.fingerprint
        )
        sync.assert_awaited_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "recovery_issue",
        [
            None,
            "replacement",
            "redis",
            "timeout",
            "docker",
            "stopped",
            "stopped_during_readiness",
            "unready",
            "inspect_recovery",
            "inspect_activation",
            "ownership",
        ],
    )
    async def test_docker_sandbox_recovers_after_identity_save_fails(
        self,
        sandbox_manager_with_mock_redis: SandboxManager,
        mocker: MockerFixture,
        recovery_issue: str | None,
    ) -> None:
        from executor_manager.executors.docker.executor import (
            CONTAINER_OWNER,
            DockerContainerNameConflict,
            DockerExecutor,
        )
        from executor_manager.models.sandbox import Sandbox, SandboxStatus
        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        mocker.patch(
            "executor_manager.services.sandbox.manager.EXECUTOR_DISPATCHER_MODE",
            "docker",
        )
        executor = object.__new__(DockerExecutor)
        container_id = "a" * 64
        stored = None
        binding = {}
        fail_identity_save = True
        readiness_reached = False
        issue = recovery_issue

        def load_session(*args: Any, **kwargs: Any) -> Sandbox | None:
            return copy.deepcopy(stored)

        def save_session(
            sandbox: Sandbox, *, reserve: bool = False, **kwargs: Any
        ) -> bool:
            nonlocal stored, fail_identity_save
            if not reserve and fail_identity_save:
                fail_identity_save = False
                return False
            stored = copy.deepcopy(sandbox)
            return True

        def submit_container(
            task: dict[str, Any], task_info: dict[str, Any], status: dict[str, Any]
        ) -> None:
            name = status["executor_name"]
            if binding:
                assert name == binding["executor_name"]
                raise DockerContainerNameConflict("Docker name is in use")
            binding.update(executor_name=name, container_id=container_id)

        def inspect_container(command: list[str], **kwargs: Any) -> SimpleNamespace:
            assert command[:3] == ["docker", "container", "inspect"]
            assert command[-1] == container_id
            if issue == "inspect_recovery" or (
                readiness_reached and issue == "inspect_activation"
            ):
                return SimpleNamespace(
                    returncode=1, stderr="Cannot connect to the Docker daemon"
                )
            if readiness_reached:
                if issue == "replacement":
                    return SimpleNamespace(
                        returncode=1, stderr=f"No such container: {container_id}"
                    )
                if issue == "timeout":
                    raise subprocess.TimeoutExpired(command, kwargs["timeout"])
                if issue == "docker":
                    raise OSError("Docker CLI unavailable")
            stopped = issue in {"stopped", "ownership"} or (
                readiness_reached and issue == "stopped_during_readiness"
            )
            running = "false" if stopped else "true"
            owner = "another-service" if issue == "ownership" else CONTAINER_OWNER
            name = binding["executor_name"]
            return SimpleNamespace(
                returncode=0,
                stdout=f"{container_id} /{name} {running} {owner} 12345 sandbox",
            )

        def load_binding(*args: Any, **kwargs: Any) -> dict[str, str]:
            if issue == "redis":
                raise RedisError("Redis unavailable")
            return dict(binding)

        executor.subprocess = SimpleNamespace(run=inspect_container)
        mocker.patch.object(
            executor, "_create_new_container", side_effect=submit_container
        )
        mocker.patch.object(
            manager._repository,
            "load_executor_binding_full",
            side_effect=load_binding,
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", side_effect=load_session
        )
        mocker.patch.object(
            manager._repository, "save_sandbox", side_effect=save_session
        )
        mocker.patch.object(manager._lifecycle_lock, "renew_owned", return_value=True)
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=executor,
        )

        async def wait_for_ready(
            executor: DockerExecutor, container_name: str
        ) -> str | None:
            nonlocal readiness_reached
            readiness_reached = True
            if issue in {"stopped_during_readiness", "unready"}:
                return None
            return "http://sandbox:8080"

        ready = mocker.patch.object(
            manager, "_wait_for_container_ready", side_effect=wait_for_ready
        )
        bind = mocker.patch.object(manager._runtime_binder, "bind")
        mocker.patch.object(manager._skill_synchronizer, "sync")
        mocker.patch.object(manager, "_ensure_sandbox_workspace", return_value=None)
        mocker.patch.object(
            manager, "_restore_sandbox_after_create", return_value=False
        )
        args = dict(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 12345},
        )

        _, error = await manager.create_sandbox(**args)
        assert error
        assert stored.status is SandboxStatus.PENDING
        assert stored.container_name != binding["executor_name"]
        stored.last_activity_at -= 100
        prior_activity = stored.last_activity_at
        ready.assert_not_awaited()

        args["metadata"]["subtask_id"] = 999
        args["user_name"] = "renamed-user"
        sandbox, error = await manager.create_sandbox(**args)
        if issue == "ownership":
            assert error and "Docker name is in use" in error
            assert not isinstance(error, SandboxLifecycleUnavailable)
            assert sandbox.status is SandboxStatus.FAILED
            ready.assert_not_awaited()
            bind.assert_not_awaited()
            return
        if issue:
            assert isinstance(error, SandboxLifecycleUnavailable)
            assert sandbox.status is SandboxStatus.PENDING
            assert stored.status is SandboxStatus.PENDING
            assert stored.last_activity_at == prior_activity
            bind.assert_not_awaited()
            if issue == "redis":
                assert manager._docker_binding_matches_session(
                    stored, binding["executor_name"], container_id
                )
            if issue in {"redis", "stopped", "inspect_recovery"}:
                ready.assert_not_awaited()
            else:
                ready.assert_awaited_once()
            if issue == "replacement":
                assert "changed before Sandbox activation" in error
                return
            if issue == "stopped":
                assert "preserved for workspace recovery" in error
                assert stored.container_name == binding["executor_name"]
                assert stored.last_activity_at == prior_activity
                issue = "redis"
                _, error = await manager.create_sandbox(**args)
                assert isinstance(error, SandboxLifecycleUnavailable)
                assert stored.container_name == binding["executor_name"]
            issue = None
            sandbox, error = await manager.create_sandbox(**args)

        assert error is None
        assert sandbox.status is SandboxStatus.RUNNING
        assert stored.last_activity_at > prior_activity
        assert stored.container_name == binding["executor_name"]
        bind.assert_awaited_once_with("http://sandbox:8080", sandbox.sandbox_id)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("lease_lost_at", ["submission", "readiness"])
    async def test_cold_sandbox_does_not_publish_after_lease_loss(
        self, sandbox_manager_with_mock_redis, mocker, lease_lost_at
    ):
        manager = sandbox_manager_with_mock_redis
        lease = SimpleNamespace(
            lock_name="task-lifecycle:12345", owner_token="owner", lost=asyncio.Event()
        )
        mocker.patch.object(
            manager, "_acquire_task_lifecycle_lease", return_value=(lease, None)
        )
        mocker.patch.object(manager, "_release_task_lifecycle_lease")
        mocker.patch.object(
            manager._lifecycle_lock,
            "renew_owned",
            return_value=lease_lost_at != "submission",
        )
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value
        executor.submit_executor.return_value = {"status": "success"}
        save = mocker.patch.object(
            manager._repository, "save_sandbox", return_value=True
        )
        bind = mocker.patch.object(manager._runtime_binder, "bind")

        async def ready(executor, container_name):
            lease.lost.set()
            return "http://sandbox:8080"

        mocker.patch.object(manager, "_wait_for_container_ready", side_effect=ready)

        _, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={"task_id": 12345},
        )

        assert error is not None and "lifecycle lock" in error
        assert executor.submit_executor.call_count == int(lease_lost_at == "readiness")
        save.assert_called_once()
        bind.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_cold_sandbox_allows_optional_runtime_heartbeat_failure(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        """A runtime bind failure must not block a healthy sandbox."""
        from executor_manager.models.sandbox import SandboxStatus
        from executor_manager.services.sandbox.runtime_binding import (
            SandboxRuntimeBindingError,
        )
        from executor_manager.services.sandbox.skill_sync import ResolvedTaskSkills

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.status = SandboxStatus.PENDING
        sample_sandbox.base_url = None
        mocker.patch.object(
            manager._skill_synchronizer,
            "resolve",
            new_callable=AsyncMock,
            return_value=ResolvedTaskSkills(),
        )
        sync = mocker.patch.object(
            manager._skill_synchronizer,
            "sync",
            new_callable=AsyncMock,
        )
        executor = mocker.MagicMock()
        executor.submit_executor.return_value = {
            "status": "success",
            "executor_name": "cold-sandbox",
        }
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=executor,
        )
        mocker.patch.object(
            manager,
            "_wait_for_container_ready",
            new_callable=AsyncMock,
            return_value="http://sandbox:8080",
        )
        mocker.patch.object(
            manager._runtime_binder,
            "bind",
            new_callable=AsyncMock,
            side_effect=SandboxRuntimeBindingError("heartbeat not received"),
        )

        error = await manager._start_sandbox_container(sample_sandbox)

        assert error is None
        assert sample_sandbox.status == SandboxStatus.RUNNING
        assert sample_sandbox.base_url == "http://sandbox:8080"
        assert sample_sandbox.metadata["heartbeat_monitoring"] == "unavailable"
        sync.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_reused_warm_sandbox_syncs_newly_loaded_skill(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        mocker,
        sample_sandbox_redis_data,
    ):
        """A reused warm sandbox must sync Skills loaded after its first use."""
        from executor_manager.services.sandbox.skill_sync import ResolvedTaskSkills

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        ensure_workspace = mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value=None,
        )
        resolved = ResolvedTaskSkills(
            skills=["abtest-file-analyzer"],
            required_skills=["abtest-file-analyzer"],
        )
        mocker.patch.object(
            manager._skill_synchronizer,
            "resolve",
            new_callable=AsyncMock,
            return_value=resolved,
        )
        sync = mocker.patch.object(
            manager._skill_synchronizer,
            "sync",
            new_callable=AsyncMock,
            return_value={"success": True},
        )
        start = mocker.patch.object(manager, "_start_sandbox_container")

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={
                "task_id": 12345,
                "auth_token": "task-jwt",
                "required_skills": '["abtest-file-analyzer"]',
            },
        )

        assert error is None
        assert sandbox.metadata["required_skills"] == ["abtest-file-analyzer"]
        assert sandbox.metadata["synced_skill_fingerprint"] == resolved.fingerprint
        ensure_workspace.assert_awaited_once_with(sandbox)
        sync.assert_awaited_once()
        start.assert_not_called()

    @pytest.mark.asyncio
    async def test_reused_sandbox_skips_unchanged_skill_fingerprint(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """Repeated tool calls must not resync an unchanged Skill plan."""
        from executor_manager.services.sandbox.skill_sync import ResolvedTaskSkills

        manager = sandbox_manager_with_mock_redis
        resolved = ResolvedTaskSkills(
            skills=["abtest-file-analyzer"],
            required_skills=["abtest-file-analyzer"],
            skill_refs={
                "abtest-file-analyzer": {
                    "skill_id": 237510,
                    "namespace": "default",
                    "content_hash": "sha256:abc",
                }
            },
        )
        sample_sandbox.metadata.update(
            {
                "auth_token": "task-jwt",
                "required_skills": ["abtest-file-analyzer"],
                "synced_skill_fingerprint": resolved.fingerprint,
            }
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value=None,
        )
        mocker.patch.object(
            manager._skill_synchronizer,
            "resolve",
            new_callable=AsyncMock,
            return_value=resolved,
        )
        sync = mocker.patch.object(
            manager._skill_synchronizer,
            "sync",
            new_callable=AsyncMock,
        )
        start = mocker.patch.object(manager, "_start_sandbox_container")

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={
                "task_id": 12345,
                "auth_token": "task-jwt",
                "required_skills": ["abtest-file-analyzer"],
            },
        )

        assert error is None
        assert sandbox is sample_sandbox
        assert sandbox.metadata["skill_sync_status"] == "ready"
        sync.assert_not_awaited()
        start.assert_not_called()

    def test_reused_sandbox_replaces_request_scoped_required_skills(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
    ):
        """A request-only Skill must not remain required on later turns."""
        sample_sandbox.metadata.update(
            {
                "required_skills": ["wegent-knowledge"],
                "bot_config": "previous-request",
            }
        )

        sandbox_manager_with_mock_redis._merge_activation_metadata(
            sample_sandbox,
            {
                "required_skills": ["abtest-file-analyzer"],
                "bot_config": "current-request",
            },
            None,
        )

        assert sample_sandbox.metadata["required_skills"] == ["abtest-file-analyzer"]
        assert sample_sandbox.metadata["bot_config"] == "current-request"

    @pytest.mark.asyncio
    async def test_reused_sandbox_skill_sync_failure_preserves_runtime(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """Skill activation failure must not mark a healthy runtime as failed."""
        from executor_manager.models.sandbox import SandboxStatus
        from executor_manager.services.sandbox.skill_sync import (
            ResolvedTaskSkills,
            SandboxSkillSyncError,
        )

        manager = sandbox_manager_with_mock_redis
        resolved = ResolvedTaskSkills(
            skills=["abtest-file-analyzer"],
            required_skills=["abtest-file-analyzer"],
        )
        sample_sandbox.metadata["auth_token"] = "task-jwt"
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        save = mocker.patch.object(
            manager._repository, "save_sandbox", return_value=True
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value=None,
        )
        mocker.patch.object(
            manager._skill_synchronizer,
            "resolve",
            new_callable=AsyncMock,
            return_value=resolved,
        )
        mocker.patch.object(
            manager._skill_synchronizer,
            "sync",
            new_callable=AsyncMock,
            side_effect=SandboxSkillSyncError("connection reset"),
        )
        start = mocker.patch.object(manager, "_start_sandbox_container")

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            metadata={
                "task_id": 12345,
                "auth_token": "task-jwt",
                "required_skills": ["abtest-file-analyzer"],
            },
        )

        assert error == "connection reset"
        assert sandbox is sample_sandbox
        assert sandbox.status == SandboxStatus.RUNNING
        assert sandbox.metadata["skill_sync_status"] == "failed"
        assert sandbox.metadata["last_skill_sync_error"] == "connection reset"
        save.assert_called_with(
            sample_sandbox, lease_owner=("task-lifecycle:12345", mocker.ANY)
        )
        start.assert_not_called()

    @pytest.mark.asyncio
    async def test_expired_healthy_sandbox_is_reused_and_renewed(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """A logical lease expiry must not discard a healthy task workspace."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.expires_at = time.time() - 1
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        mocker.patch.object(
            manager,
            "_ensure_sandbox_workspace",
            new_callable=AsyncMock,
            return_value=None,
        )
        mocker.patch.object(
            manager,
            "_prepare_sandbox_skills",
            new_callable=AsyncMock,
            return_value=None,
        )
        start = mocker.patch.object(manager, "_start_sandbox_container")

        sandbox, error = await manager.create_sandbox(
            shell_type="ClaudeCode",
            user_id=100,
            user_name="testuser",
            timeout=1800,
            metadata={"task_id": 12345},
        )

        assert error is None
        assert sandbox is sample_sandbox
        assert sandbox.expires_at > time.time()
        start.assert_not_called()

    @pytest.mark.asyncio
    async def test_reuse_rejects_a_write_after_sandbox_lifecycle_changes(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        mocker.patch.object(manager, "_ensure_sandbox_workspace", return_value=None)
        mocker.patch.object(manager, "_prepare_sandbox_skills", return_value=None)
        save = mocker.patch.object(
            manager._repository, "save_sandbox", return_value=False
        )

        _, error = await manager.create_sandbox(
            "ClaudeCode", 1, "test", metadata={"task_id": 12345}
        )

        assert isinstance(error, SandboxLifecycleUnavailable)
        save.assert_called_once_with(
            sample_sandbox, lease_owner=("task-lifecycle:12345", mocker.ANY)
        )

    @pytest.mark.asyncio
    async def test_cold_sync_failure_keeps_healthy_container_for_retry(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """A post-start Skill failure must preserve the new healthy container."""
        from executor_manager.models.sandbox import SandboxStatus
        from executor_manager.services.sandbox.skill_sync import (
            ResolvedTaskSkills,
            SandboxSkillSyncError,
        )

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.status = SandboxStatus.PENDING
        sample_sandbox.base_url = None
        resolved = ResolvedTaskSkills(
            skills=["abtest-file-analyzer"],
            required_skills=["abtest-file-analyzer"],
        )
        mocker.patch.object(
            manager._skill_synchronizer,
            "resolve",
            new_callable=AsyncMock,
            return_value=resolved,
        )
        mocker.patch.object(
            manager._skill_synchronizer,
            "sync",
            new_callable=AsyncMock,
            side_effect=SandboxSkillSyncError("sync timeout"),
        )
        executor = mocker.MagicMock()
        executor.submit_executor.return_value = {
            "status": "success",
            "executor_name": "cold-sandbox",
        }
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=executor,
        )
        mocker.patch.object(
            manager,
            "_wait_for_container_ready",
            new_callable=AsyncMock,
            return_value="http://sandbox:8080",
        )
        mocker.patch.object(
            manager._runtime_binder,
            "bind",
            new_callable=AsyncMock,
        )

        error = await manager._start_sandbox_container(sample_sandbox)

        assert error == "sync timeout"
        assert sample_sandbox.status == SandboxStatus.RUNNING
        assert sample_sandbox.base_url == "http://sandbox:8080"
        assert sample_sandbox.metadata["skill_sync_status"] == "failed"

    # ----- get_sandbox Tests -----

    @pytest.mark.asyncio
    async def test_cold_sandbox_does_not_start_without_a_reservation(
        self, sandbox_manager_with_mock_redis, mocker
    ):
        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        mocker.patch.object(manager._repository, "load_sandbox", return_value=None)
        mocker.patch.object(manager._repository, "save_sandbox", return_value=False)
        start = mocker.patch.object(manager, "_start_sandbox_container")

        _, error = await manager.create_sandbox(
            "ClaudeCode", 1, "test", metadata={"task_id": 12345}
        )

        assert isinstance(error, SandboxLifecycleUnavailable)
        start.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_get_sandbox_found(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test returns sandbox when found."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )

        sandbox = await manager.get_sandbox("12345")

        assert sandbox is not None
        assert sandbox.sandbox_id == "12345"

    @pytest.mark.asyncio
    async def test_runtime_routes_hide_a_retained_restore_record(
        self, sandbox_manager_with_mock_redis, mock_redis_client, sample_sandbox, mocker
    ):
        from fastapi import HTTPException

        from executor_manager.routers import sandbox as routes

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.set_terminated()
        sample_sandbox.metadata["workspace_restore_pending"] = True
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mock_redis_client.hgetall.return_value = {
            "__sandbox__": json.dumps(
                {
                    "status": sample_sandbox.status.value,
                    "metadata": sample_sandbox.metadata,
                }
            )
        }
        delete = mocker.patch.object(manager._repository, "delete_sandbox_if_current")
        mocker.patch.object(routes, "get_sandbox_manager", return_value=manager)
        request = mocker.Mock(client=None)

        for route in (
            routes.get_sandbox,
            routes.terminate_sandbox,
            routes.list_executions,
        ):
            with pytest.raises(HTTPException) as exc:
                await route(sample_sandbox.sandbox_id, request)
            assert exc.value.status_code == 404

        sandbox_id = sample_sandbox.sandbox_id
        assert await manager.keep_alive(sandbox_id) == (
            None,
            f"Sandbox {sandbox_id} not found",
        )
        assert await manager.create_execution(sandbox_id, "test prompt") == (
            None,
            f"Sandbox {sandbox_id} not found",
        )
        delete.assert_not_called()
        mock_redis_client.zrange.assert_not_called()

    @pytest.mark.asyncio
    async def test_get_sandbox_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns None when not found."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        sandbox = await manager.get_sandbox("nonexistent")

        assert sandbox is None

    @pytest.mark.asyncio
    @pytest.mark.parametrize("runtime_status", ["success", "failed", "replaced"])
    async def test_get_sandbox_health_check_fails(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        runtime_status,
    ):
        """Remove only the unhealthy runtime and return a healthy replacement."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        check_health = mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=False
        )
        if runtime_status == "replaced":
            replacement = json.loads(sample_sandbox_redis_data)
            replacement["container_name"] = "replacement"
            replacement["base_url"] = "http://replacement:8080"
            replacement_data = json.dumps(replacement)
            mock_redis_client.hget.side_effect = [
                sample_sandbox_redis_data,
                replacement_data,
                replacement_data,
            ]
            check_health.side_effect = lambda url: url == replacement["base_url"]
        delete_sandbox = mocker.patch.object(
            manager._repository, "delete_sandbox_if_current", return_value=True
        )
        executor = MagicMock()
        executor.delete_executor.return_value = {"status": runtime_status}
        executor.delete_executor_by_task_id.return_value = {"status": runtime_status}
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=executor,
        )

        sandbox = await manager.get_sandbox("12345", check_health=True)

        if runtime_status == "replaced":
            assert sandbox is not None
            assert sandbox.container_name == replacement["container_name"]
            check_health.assert_called_with(replacement["base_url"])
            executor.delete_executor.assert_not_called()
            executor.delete_executor_by_task_id.assert_not_called()
        else:
            assert sandbox is None
        if runtime_status == "success":
            delete_sandbox.assert_called_once_with(
                "12345", mocker.ANY, lease_owner=mocker.ANY
            )
        else:
            delete_sandbox.assert_not_called()

    @pytest.mark.asyncio
    async def test_failed_runtime_removal_does_not_replace_sandbox(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=False
        )
        terminate = mocker.patch.object(
            manager, "_terminate_sandbox_locked", return_value=(True, "Terminated")
        )

        sandbox = await manager.get_sandbox("12345", check_health=True)

        assert sandbox is None
        terminate.assert_awaited_once()
        assert terminate.await_args.args[0] == "12345"
        assert terminate.await_args.args[2].sandbox_id == "12345"

    @pytest.mark.asyncio
    async def test_get_sandbox_discards_probe_result_if_runtime_was_replaced(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        replacement = copy.copy(sample_sandbox)
        replacement.created_at += 1
        mocker.patch.object(
            manager._repository,
            "load_sandbox",
            side_effect=[sample_sandbox, replacement],
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )

        assert await manager.get_sandbox("12345") is None

    @pytest.mark.asyncio
    @pytest.mark.parametrize("lifecycle_busy", [False, True])
    async def test_failed_health_check_preserves_busy_or_recovered_runtime(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, lifecycle_busy
    ):
        manager = sandbox_manager_with_mock_redis
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", side_effect=[False, True]
        )
        if lifecycle_busy:
            mocker.patch.object(
                manager, "_try_acquire_task_lifecycle_lease", return_value=None
            )
        terminate = mocker.patch.object(manager, "_terminate_sandbox_locked")

        result = await manager.get_sandbox("12345")

        assert result is (None if lifecycle_busy else sample_sandbox)
        terminate.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_create_preserves_terminating_runtime_when_cleanup_cannot_finish(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.set_terminating()
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            return_value=(False, "Cleanup unavailable"),
        )
        provision = mocker.patch.object(manager, "_start_sandbox_container")

        sandbox, error = await manager.create_sandbox(
            "ClaudeCode", 1, "test", metadata={"task_id": 12345}
        )

        assert sandbox is sample_sandbox
        assert error == "Cleanup unavailable"
        provision.assert_not_awaited()

    # ----- terminate_sandbox Tests -----

    @pytest.mark.asyncio
    @pytest.mark.parametrize("replaced", [False, True])
    async def test_refresh_activity_only_writes_current_sandbox(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker, replaced
    ):
        manager = sandbox_manager_with_mock_redis
        current = copy.copy(sample_sandbox)
        if replaced:
            current.created_at += 1
        mocker.patch.object(manager._repository, "load_sandbox", return_value=current)
        save = mocker.patch.object(
            manager._repository, "save_sandbox", return_value=True
        )

        refreshed, _ = await manager.refresh_sandbox_activity(
            sample_sandbox.sandbox_id, expected_runtime=sample_sandbox
        )
        assert (refreshed is not None) is not replaced
        if replaced:
            save.assert_not_called()
        else:
            assert current.last_activity_at > sample_sandbox.last_activity_at
            assert save.call_args.args[0] is current

    @pytest.mark.asyncio
    async def test_repeated_cancellation_keeps_cleanup_lease(
        self, sandbox_manager_with_mock_redis, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        lease = MagicMock()
        lease.lost.is_set.return_value = False
        mocker.patch.object(
            manager, "_try_acquire_task_lifecycle_lease", return_value=lease
        )
        mocker.patch.object(manager._repository, "load_sandbox", return_value=None)
        release = mocker.patch.object(manager, "_release_task_lifecycle_lease")
        started = asyncio.Event()
        finish = Event()
        loop = asyncio.get_running_loop()

        def delete_runtime(*args, **kwargs):
            loop.call_soon_threadsafe(started.set)
            assert finish.wait(2)

        mocker.patch.object(manager, "_delete_task_sandbox", side_effect=delete_runtime)
        cleanup = asyncio.create_task(manager.cleanup_sandbox_by_task_id(task_id=12345))
        await started.wait()
        cleanup.cancel()
        await asyncio.sleep(0)
        cleanup.cancel()
        await asyncio.sleep(0)
        release.assert_not_awaited()

        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await cleanup
        release.assert_awaited_once_with(lease)

    @pytest.mark.asyncio
    async def test_e2b_delete_does_not_remove_replacement_after_lookup(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        from fastapi import HTTPException, Request

        from executor_manager.routers import e2b

        manager = sandbox_manager_with_mock_redis
        replacement = copy.copy(sample_sandbox)
        replacement.created_at += 1
        mocker.patch.object(e2b, "get_sandbox_manager", return_value=manager)
        mocker.patch.object(e2b, "_find_sandbox_by_e2b_id", return_value=sample_sandbox)
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=replacement
        )
        remove = mocker.patch.object(manager, "_delete_sandbox_container")

        with pytest.raises(HTTPException) as error:
            await e2b.delete_sandbox("original-e2b-id", Request({"type": "http"}))

        assert error.value.status_code == 404
        assert error.value.detail["code"] == "not_found"
        remove.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("index_state", ["valid", "unowned", "mismatched"])
    async def test_e2b_delete_uses_index_before_reading_other_sessions(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        index_state,
    ):
        from fastapi import HTTPException, Request

        from executor_manager.routers import e2b

        manager = sandbox_manager_with_mock_redis
        record = json.loads(sample_sandbox_redis_data)
        record["metadata"]["e2b_sandbox_id"] = (
            "other-e2b-id" if index_state == "mismatched" else "test-e2b-id"
        )
        mock_redis_client.get.return_value = "12345"
        if index_state != "unowned":
            mock_redis_client.zscore.return_value = 1.0
        mock_redis_client.hget.return_value = json.dumps(record)
        mocker.patch.object(e2b, "get_sandbox_manager", return_value=manager)
        remove = mocker.patch.object(
            manager, "_terminate_sandbox_locked", return_value=(True, "terminated")
        )

        request = Request({"type": "http"})
        if index_state != "valid":
            with pytest.raises(HTTPException) as error:
                await e2b.delete_sandbox("test-e2b-id", request)
            assert error.value.status_code == 404
            remove.assert_not_awaited()
            return

        mock_redis_client.zrange.side_effect = OSError("Index scan unavailable")
        response = await e2b.delete_sandbox("test-e2b-id", request)

        assert response.status_code == 204
        assert remove.await_args.args[0] == "12345"
        mock_redis_client.zrange.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("matching_record", [False, True])
    async def test_e2b_delete_checks_legacy_sessions_after_invalid_record(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        matching_record,
    ):
        from fastapi import HTTPException, Request

        from executor_manager.routers import e2b

        manager = sandbox_manager_with_mock_redis
        record = json.loads(sample_sandbox_redis_data)
        record["metadata"]["e2b_sandbox_id"] = "test-e2b-id"
        mock_redis_client.zrange.return_value = ["12344", "12345"]
        mock_redis_client.hget.side_effect = [
            "{",
            json.dumps(record) if matching_record else None,
            json.dumps(record),
        ]
        mocker.patch.object(e2b, "get_sandbox_manager", return_value=manager)
        remove = mocker.patch.object(
            manager, "_terminate_sandbox_locked", return_value=(True, "terminated")
        )

        request = Request({"type": "http"})
        if matching_record:
            response = await e2b.delete_sandbox("test-e2b-id", request)
            assert response.status_code == 204
            assert remove.await_args.args[0] == "12345"
        else:
            with pytest.raises(HTTPException) as error:
                await e2b.delete_sandbox("test-e2b-id", request)
            assert error.value.status_code == 503
            remove.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("entry_point", ["task", "e2b", "e2b_numeric"])
    @pytest.mark.parametrize("storage_failed", [False, True])
    async def test_delete_distinguishes_lookup_failure_from_missing_sandbox(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        mocker,
        entry_point,
        storage_failed,
    ):
        from fastapi import HTTPException, Request

        from executor_manager.routers import e2b, sandbox

        if storage_failed:
            if entry_point == "e2b":
                mock_redis_client.zrange.side_effect = OSError("Redis unavailable")
            else:
                mock_redis_client.hget.side_effect = OSError("Redis unavailable")
        routes = sandbox if entry_point == "task" else e2b
        mocker.patch.object(
            routes, "get_sandbox_manager", return_value=sandbox_manager_with_mock_redis
        )
        delete = (
            sandbox.terminate_sandbox if entry_point == "task" else e2b.delete_sandbox
        )
        sandbox_id = "test-e2b-id" if entry_point == "e2b" else "12345"

        with pytest.raises(HTTPException) as error:
            await delete(sandbox_id, Request({"type": "http"}))

        assert error.value.status_code == (503 if storage_failed else 404)
        mock_redis_client.delete.assert_not_called()

    @pytest.mark.asyncio
    async def test_terminate_sandbox_success(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test successful sandbox termination."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mocker.patch.object(
            manager._repository, "delete_sandbox_if_current", return_value=True
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        mock_executor = MagicMock()
        mock_executor.delete_executor.return_value = {"status": "success"}
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )

        success, message = await manager.terminate_sandbox("12345")

        assert success is True
        assert "terminated successfully" in message

    @pytest.mark.asyncio
    async def test_terminate_sandbox_resumes_after_partial_redis_write(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        stored = copy.deepcopy(sample_sandbox)

        def save_sandbox(sandbox, **kwargs):
            nonlocal stored
            stored = copy.deepcopy(sandbox)
            return stored.cleanup_container_removed

        mocker.patch.object(
            manager._repository,
            "load_sandbox",
            side_effect=lambda _key, **_kwargs: copy.deepcopy(stored),
        )
        save = mocker.patch.object(
            manager._repository, "save_sandbox", side_effect=save_sandbox
        )
        delete = mocker.patch.object(
            manager, "_delete_sandbox_container", return_value=True
        )
        mocker.patch.object(
            manager._repository, "delete_sandbox_if_current", return_value=True
        )

        success, _ = await manager.terminate_sandbox("12345")
        assert success is False
        delete.assert_not_called()

        success, _ = await manager.terminate_sandbox("12345")
        assert success is True
        assert save.call_count == 2
        assert stored.cleanup_container_removed
        delete.assert_called_once()

    @pytest.mark.asyncio
    async def test_terminate_sandbox_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns error for non-existent sandbox."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        success, message = await manager.terminate_sandbox("nonexistent")

        assert success is False
        assert "not found" in message

    @pytest.mark.asyncio
    @pytest.mark.parametrize("storage_unavailable", [False, True])
    async def test_cleanup_resumes_metadata_removal_after_container_is_gone(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
        storage_unavailable,
    ):
        from executor_manager.services.sandbox.repository import (
            ExecutionStorageUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        stored = copy.deepcopy(sample_sandbox)

        def persist(sandbox, **kwargs):
            nonlocal stored
            stored = copy.deepcopy(sandbox)
            return True

        mocker.patch.object(
            manager._repository,
            "load_sandbox",
            side_effect=lambda _key, **_kwargs: copy.deepcopy(stored),
        )
        mocker.patch.object(manager._repository, "save_sandbox", side_effect=persist)
        mocker.patch.object(
            manager._repository,
            "delete_sandbox_if_current",
            side_effect=[
                (
                    ExecutionStorageUnavailable("Redis unavailable")
                    if storage_unavailable
                    else False
                ),
                True,
            ],
        )
        binding = mocker.patch.object(
            manager._repository, "load_executor_binding_full", return_value=None
        )
        revoke = mocker.patch.object(
            manager._repository, "revoke_executor_binding", return_value=True
        )
        callback = mocker.patch.object(
            manager,
            "_post_workspace_archive_callback",
            return_value={"success": True, "archive": None},
        )
        executor = MagicMock()
        executor.delete_executor.return_value = {"status": "success"}
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=executor,
        )

        first = await manager.cleanup_sandbox_by_task_id(
            task_id=12345, archive_before_delete=True
        )
        binding.return_value = {
            "executor_name": "replacement",
            "container_id": "b" * 64,
        }
        second = await manager.cleanup_sandbox_by_task_id(
            task_id=12345, archive_before_delete=True
        )

        assert first["skipped"] and not first["redis_cleared"]
        assert first["reason"] == (
            "sandbox_storage_unavailable" if storage_unavailable else "delete_failed"
        )
        assert second["reason"] == "sandbox_metadata_cleared"
        assert stored.cleanup_container_removed and stored.cleanup_archive == "EMPTY"
        callback.assert_awaited_once()
        executor.delete_executor.assert_called_once()
        binding.assert_called_once()
        revoke.assert_called_once()

    @pytest.mark.asyncio
    async def test_cleanup_retries_revocation_for_removed_docker_id(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        from executor_manager.services.sandbox.manager import DockerExecutor

        manager = sandbox_manager_with_mock_redis
        container_id = "a" * 64
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager._repository,
            "load_executor_binding_full",
            return_value={
                "executor_name": sample_sandbox.container_name,
                "container_id": container_id,
            },
        )
        revoke = mocker.patch.object(
            manager._repository, "revoke_executor_binding", side_effect=[None, True]
        )
        clear = mocker.patch.object(
            manager._repository, "delete_sandbox_if_current", return_value=True
        )
        docker = mocker.Mock(spec=DockerExecutor)
        docker.delete_executor.side_effect = [
            {"status": "success", "container_id": container_id},
            {"status": "not_found", "container_id": container_id},
        ]
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=docker,
        )

        first = await manager.cleanup_sandbox_by_task_id(
            task_id=12345, archive_before_delete=False
        )
        assert first["deleted"] and not first["redis_cleared"]
        clear.assert_not_called()

        retry = await manager.cleanup_sandbox_by_task_id(
            task_id=12345, archive_before_delete=False
        )
        assert retry["redis_cleared"]
        assert revoke.call_count == 2
        clear.assert_called_once()
        remove = mocker.call(
            sample_sandbox.container_name,
            can_delete=mocker.ANY,
            expected_container_id=container_id,
        )
        assert docker.delete_executor.call_args_list == [remove, remove]
        docker.delete_executor_by_task_id.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("wait_for_owner", [False, True])
    async def test_cancelled_acquisition_releases_late_owner(
        self, sandbox_manager_with_mock_redis, mocker, wait_for_owner
    ):
        manager = sandbox_manager_with_mock_redis
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release_worker = Event()

        def acquire(*_):
            loop.call_soon_threadsafe(started.set)
            assert release_worker.wait(2)
            return "owner"

        mocker.patch.object(
            manager._lifecycle_lock, "acquire_owned", side_effect=acquire
        )
        release = mocker.patch.object(manager._lifecycle_lock, "release_owned")
        acquire_lease = (
            manager._acquire_task_lifecycle_lease
            if wait_for_owner
            else manager._try_acquire_task_lifecycle_lease
        )
        waiter = asyncio.create_task(acquire_lease("12345"))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            waiter.cancel()
        finally:
            release_worker.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(waiter, timeout=2)
        release.assert_called_once_with("task-lifecycle:12345", "owner")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("revoke_succeeds", [False, True])
    async def test_terminate_sandbox_cleans_redis(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        revoke_succeeds,
    ):
        """Test Redis cleanup after termination."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.hget.return_value = json.dumps(
            {**json.loads(sample_sandbox_redis_data), "status": "terminating"}
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        mock_executor = MagicMock()
        mock_executor.delete_executor.return_value = {"status": "success"}
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )

        if not revoke_succeeds:
            from executor_manager.services.sandbox.manager import (
                SandboxLifecycleUnavailable,
            )

            mocker.patch.object(
                manager._repository, "revoke_executor_binding", return_value=None
            )
            success, reason = await manager.terminate_sandbox("12345")
            assert not success
            assert isinstance(reason, SandboxLifecycleUnavailable)
            pipe.zrem.assert_not_called()
            pipe.delete.assert_not_called()
            return

        await manager.terminate_sandbox("12345")

        pipe.zrem.assert_called()
        pipe.delete.assert_called()
        pipe.execute.assert_called_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("lookup_status", ["failed", "not_found", "success"])
    @pytest.mark.parametrize("admin_cleanup", [False, True])
    async def test_sandbox_removal_retries_without_clearing_live_credentials(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        lookup_status,
        admin_cleanup,
    ):
        from executor_manager.services.sandbox.manager import (
            SandboxLifecycleUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.hget.return_value = json.dumps(
            {**json.loads(sample_sandbox_redis_data), "status": "terminating"}
        )
        mock_redis_client.get.return_value = json.dumps(
            {"executor_name": "wegent-task-testuser-12345", "container_id": "a" * 64}
        )
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value
        executor.delete_executor.side_effect = [
            {"status": "failed", "error_msg": "runtime temporarily unavailable"},
            {"status": "success", "container_id": "a" * 64},
        ]
        executor.delete_executor_by_task_id.return_value = {
            "status": lookup_status,
            "deleted_containers": (
                ["wegent-task-testuser-orphan"] if lookup_status == "success" else []
            ),
        }
        revoke = mocker.spy(manager._repository, "revoke_executor_binding")

        if admin_cleanup:
            result = await manager.cleanup_sandbox_by_task_id(
                task_id=12345, archive_before_delete=False
            )
            assert result["reason"] == "delete_failed"
            assert result["redis_cleared"] is False
        else:
            success, reason = await manager.terminate_sandbox("12345")
            assert not success
            assert isinstance(reason, SandboxLifecycleUnavailable)

        revoke.assert_not_called()
        mock_redis_client.delete.assert_not_called()
        assert manager._repository.load_sandbox("12345").status.value == "running"

        if admin_cleanup:
            result = await manager.cleanup_sandbox_by_task_id(
                task_id=12345, archive_before_delete=False
            )
            assert result["deleted"] is True
            assert result["redis_cleared"] is True
        else:
            success, _ = await manager.terminate_sandbox("12345")
            assert success is True
        revoke.assert_called_once_with(
            12345,
            expected_executor_name="wegent-task-testuser-12345",
            expected_callback_token="",
            expected_container_id="a" * 64,
            expect_missing=False,
            sandbox=True,
            lease_owner=mocker.ANY,
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("named_status", "label_status", "target_name"),
        [
            ("unauthorized", "success", "wegent-task-testuser-orphan"),
            ("failed", "success", "wegent-task-testuser-12345"),
            ("failed", "not_found", "wegent-task-testuser-12345"),
        ],
    )
    async def test_cleanup_sandbox_by_task_id_can_recover_via_label(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        named_status,
        label_status,
        target_name,
    ):
        """Label lookup can recover from a stale name or retry the named removal."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.hget.return_value = json.dumps(
            {**json.loads(sample_sandbox_redis_data), "status": "terminating"}
        )
        mock_executor = MagicMock()
        mock_executor.delete_executor.return_value = {
            "status": named_status,
            "error_msg": "named removal unsuccessful",
        }
        outcome_key = (
            "deleted_containers" if label_status == "success" else "absent_containers"
        )
        label_result = {
            "status": label_status,
            outcome_key: [target_name],
            "confirmed_container_ids": {target_name: "a" * 64},
        }
        revoke = mocker.spy(manager._repository, "revoke_executor_binding")
        loop = asyncio.get_running_loop()

        def delete_by_label(task_id, *, can_delete, sandbox_only):
            assert can_delete()
            assert sandbox_only
            loop_advanced = Event()
            loop.call_soon_threadsafe(loop_advanced.set)
            assert loop_advanced.wait(2), "Container lookup blocked the event loop"
            return label_result

        mock_executor.delete_executor_by_task_id.side_effect = delete_by_label
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )

        result = await manager.cleanup_sandbox_by_task_id(
            task_id=12345,
            dry_run=False,
            archive_before_delete=False,
        )

        assert result["deleted"] is (label_status == "success")
        assert result["redis_cleared"] is True
        assert result["delete_result"] == label_result
        revoke.assert_called_once_with(
            12345,
            expected_executor_name="",
            expected_callback_token="",
            expected_container_id="",
            expect_missing=True,
            sandbox=True,
            lease_owner=mocker.ANY,
        )
        mock_executor.delete_executor.assert_called_once_with(
            "wegent-task-testuser-12345", can_delete=mocker.ANY
        )
        mock_executor.delete_executor_by_task_id.assert_called_once_with(
            "12345", sandbox_only=True, can_delete=mocker.ANY
        )
        pipe.zrem.assert_called()
        pipe.delete.assert_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("lost_before_fallback", [False, True])
    async def test_admin_cleanup_skips_delete_after_losing_lifecycle_lease(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        lost_before_fallback,
    ):
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value
        executor.delete_executor.return_value = {"status": "failed"}
        renew = mocker.patch.object(
            manager._lifecycle_lock,
            "renew_owned",
            side_effect=[True, False] if lost_before_fallback else [False],
        )

        result = await manager.cleanup_sandbox_by_task_id(
            task_id=12345, archive_before_delete=False
        )

        assert result["reason"] == "lifecycle_busy"
        assert result["redis_cleared"] is False
        assert renew.call_count == (2 if lost_before_fallback else 1)
        assert executor.delete_executor.call_count == int(lost_before_fallback)
        executor.delete_executor_by_task_id.assert_not_called()
        mock_redis_client.delete.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("tracked_by_manager", [False, True])
    async def test_admin_cleanup_keeps_orphan_index_until_binding_is_revoked(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        mocker,
        tracked_by_manager,
    ):
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None
        mock_redis_client.zscore.return_value = 1.0 if tracked_by_manager else None
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.hget.return_value = None
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value
        executor.delete_executor_by_task_id.return_value = {"status": "not_found"}
        revoke = mocker.patch.object(
            manager._repository, "revoke_executor_binding", side_effect=[None, True]
        )

        result = await manager.cleanup_sandbox_by_task_id(task_id=12345)

        if not tracked_by_manager:
            assert result["redis_cleared"] is True
            revoke.assert_not_called()
            return

        assert result["reason"] == "sandbox_storage_unavailable"
        assert result["redis_cleared"] is False
        assert revoke.call_args.args == (12345,)
        assert revoke.call_args.kwargs["sandbox"]
        pipe.zrem.assert_not_called()

        result = await manager.cleanup_sandbox_by_task_id(task_id=12345)

        assert result["redis_cleared"] is True
        assert revoke.call_count == 2
        pipe.zrem.assert_any_call(manager._repository.active_sandboxes_zset, "12345")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("reuse_name", [False, True])
    async def test_task_cleanup_preserves_runtime_replaced_during_archive(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        reuse_name,
    ):
        manager = sandbox_manager_with_mock_redis
        original = json.loads(sample_sandbox_redis_data)
        replacement = {**original, "created_at": original["created_at"] + 1}
        if not reuse_name:
            replacement["container_name"] = "replacement"
        mock_redis_client.hget.return_value = sample_sandbox_redis_data

        async def archive(sandbox):
            assert sandbox.created_at == original["created_at"]
            mock_redis_client.hget.return_value = json.dumps(replacement)
            return _SandboxArchiveOutcome.ARCHIVED

        mocker.patch.object(
            manager, "_archive_sandbox_before_cleanup", side_effect=archive
        )
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value

        result = await manager.cleanup_sandbox_by_task_id(task_id=12345)

        assert result["archived"] is True
        assert result["skipped"] is True
        assert result["reason"] == "sandbox_replaced"
        assert result["redis_cleared"] is False
        executor.delete_executor.assert_not_called()
        executor.delete_executor_by_task_id.assert_not_called()
        mock_redis_client.delete.assert_not_called()

    # ----- keep_alive Tests -----

    @pytest.mark.asyncio
    @pytest.mark.parametrize("condition", ["healthy", "replaced", "storage_failed"])
    async def test_keep_alive_revalidates_before_persisting(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        condition,
    ):
        """Renew only the observed runtime and require a successful write."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        if condition == "replaced":
            replacement = json.loads(sample_sandbox_redis_data)
            replacement["created_at"] += 1
            mock_redis_client.hget.side_effect = [
                sample_sandbox_redis_data,
                json.dumps(replacement),
            ]
        elif condition == "storage_failed":
            mocker.patch.object(manager._repository, "save_sandbox", return_value=False)

        sandbox, error = await manager.keep_alive("12345", additional_timeout=600)

        if condition == "healthy":
            assert error is None
            assert sandbox is not None
            assert sandbox.expires_at > time.time()
        else:
            assert sandbox is None
            assert error
            if condition == "replaced":
                mock_redis_client.hset.assert_not_called()

    @pytest.mark.asyncio
    async def test_keep_alive_sandbox_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns error for non-existent sandbox."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        sandbox, error = await manager.keep_alive("nonexistent")

        assert sandbox is None
        assert "not found" in error

    # ----- create_execution Tests -----

    @pytest.mark.asyncio
    async def test_create_execution_sandbox_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns error for non-existent sandbox."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        execution, error = await manager.create_execution(
            sandbox_id="nonexistent", prompt="Test prompt", metadata={"subtask_id": 1}
        )

        assert execution is None
        assert "not found" in error

    @pytest.mark.asyncio
    async def test_create_execution_missing_subtask_id(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test requires subtask_id in metadata."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )

        execution, error = await manager.create_execution(
            sandbox_id="12345", prompt="Test prompt", metadata={}  # Missing subtask_id
        )

        assert execution is None
        assert "subtask_id is required" in error

    @pytest.mark.asyncio
    @pytest.mark.parametrize("condition", ["healthy", "removed", "storage_failed"])
    async def test_create_execution_success(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        condition,
    ):
        """Test successful execution creation."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        lease_held = False

        def acquire(name, _ttl):
            nonlocal lease_held
            assert name == "task-lifecycle:12345"
            lease_held = True
            return "owner"

        def release(_name, _owner):
            nonlocal lease_held
            lease_held = False

        def save_execution(_execution, *, expected_runtime, lease_owner):
            assert expected_runtime.sandbox_id == "12345"
            assert lease_owner == ("task-lifecycle:12345", "owner")
            assert lease_held
            return condition != "storage_failed"

        mocker.patch.object(
            manager._lifecycle_lock, "acquire_owned", side_effect=acquire
        )
        mocker.patch.object(
            manager._lifecycle_lock, "release_owned", side_effect=release
        )
        save = mocker.patch.object(
            manager._repository, "save_execution", side_effect=save_execution
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )

        # Mock _run_execution to avoid actual HTTP call
        run = mocker.patch.object(manager, "_run_execution", new_callable=AsyncMock)

        if condition == "removed":
            mock_redis_client.hget.side_effect = [
                sample_sandbox_redis_data,
                sample_sandbox_redis_data,
                None,
            ]

        execution, error = await manager.create_execution(
            sandbox_id="12345", prompt="Test prompt", metadata={"subtask_id": 1}
        )

        if condition == "healthy":
            assert error is None
            assert execution is not None
            assert execution.prompt == "Test prompt"
            run.assert_called_once()
            save.assert_called_once()
            assert any(
                "ZADD" in redis_call.args[0]
                for redis_call in mock_redis_client.eval.call_args_list
            )
        else:
            assert execution is None
            assert error
            run.assert_not_called()
            if condition == "removed":
                save.assert_not_called()
                mock_redis_client.hset.assert_not_called()
            else:
                from executor_manager.services.sandbox.manager import (
                    SandboxLifecycleUnavailable,
                )

                assert isinstance(error, SandboxLifecycleUnavailable)

    @pytest.mark.asyncio
    async def test_create_execution_dispatches_if_request_is_cancelled_during_unlock(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )
        unlocking = asyncio.Event()
        dispatch = asyncio.Event()
        original_release = manager._release_task_lifecycle_lease

        async def release(lease):
            unlocking.set()
            try:
                await asyncio.Future()
            finally:
                await original_release(lease)

        async def run(sandbox, execution, timeout):
            dispatch.set()

        mocker.patch.object(
            manager, "_release_task_lifecycle_lease", side_effect=release
        )
        mocker.patch.object(manager, "_run_execution", side_effect=run)
        submission = asyncio.create_task(
            manager.create_execution(
                sandbox_id="12345", prompt="Test prompt", metadata={"subtask_id": 1}
            )
        )
        try:
            await asyncio.wait_for(unlocking.wait(), timeout=1)
        finally:
            submission.cancel()
            with pytest.raises(asyncio.CancelledError):
                await submission

        await asyncio.wait_for(dispatch.wait(), timeout=1)

    # ----- get_execution Tests -----

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "change", ["removed_before", "removed_during", "paused", "retried", "completed"]
    )
    async def test_background_execution_rechecks_sandbox_before_dispatch_and_write(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        sample_execution,
        mocker,
        change,
    ):
        from executor_manager.models.sandbox import ExecutionStatus, SandboxStatus

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.expires_at = None
        current = copy.copy(sample_sandbox)
        if change == "paused":
            current.status = SandboxStatus.PENDING
            records = [current, current]
        elif change == "removed_before":
            records = [None, None]
        else:
            records = [current, None if change == "removed_during" else current]
        stored = copy.copy(sample_execution)
        updated = copy.copy(stored)
        if change == "retried":
            updated.execution_id = "new-execution"
        elif change == "completed":
            updated.set_completed("Done")
        attempts = iter(zip(records, [stored, updated]))
        writes = []

        def persist(state, *, expected_runtime, raise_on_storage_error):
            assert expected_runtime is sample_sandbox
            assert raise_on_storage_error
            runtime, current_execution = next(attempts)
            if runtime is None or current_execution.execution_id != state.execution_id:
                return False
            if current_execution.status is ExecutionStatus.COMPLETED:
                return False
            if (
                state.status is ExecutionStatus.RUNNING
                and runtime.status is not SandboxStatus.RUNNING
            ):
                return False
            writes.append(state.status)
            return True

        mocker.patch.object(manager._repository, "save_execution", side_effect=persist)
        send = mocker.patch.object(
            manager._execution_runner,
            "send_execution_request",
            return_value=(False, "Connection closed"),
        )

        await manager._run_execution(sample_sandbox, sample_execution, 30)

        if change in {"removed_before", "paused"}:
            send.assert_not_awaited()
            assert not writes
            assert sample_execution.status == ExecutionStatus.FAILED
        else:
            send.assert_awaited_once()
            assert writes == [ExecutionStatus.RUNNING]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("completed_before_retry", [False, True])
    async def test_failed_execution_status_write_rechecks_before_retry(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        sample_execution,
        mocker,
        completed_before_retry,
    ):
        from executor_manager.models.sandbox import ExecutionStatus
        from executor_manager.services.sandbox.repository import (
            ExecutionStorageUnavailable,
        )

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.expires_at = None
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        stored = copy.copy(sample_execution)
        fail_terminal_write = True

        def save_execution(state, *, expected_runtime, raise_on_storage_error):
            nonlocal stored, fail_terminal_write
            assert expected_runtime is sample_sandbox
            assert raise_on_storage_error
            if state.status == ExecutionStatus.FAILED and fail_terminal_write:
                fail_terminal_write = False
                if completed_before_retry:
                    stored.set_completed("Done")
                raise ExecutionStorageUnavailable("Redis temporarily unavailable")
            if stored.status is ExecutionStatus.COMPLETED:
                return False
            stored = copy.copy(state)
            return True

        mocker.patch.object(
            manager._repository, "load_execution", side_effect=lambda *_: stored
        )
        mocker.patch.object(
            manager._repository, "save_execution", side_effect=save_execution
        )
        send = mocker.patch.object(
            manager._execution_runner,
            "send_execution_request",
            return_value=(False, "Connection closed"),
        )

        await manager._run_execution(sample_sandbox, sample_execution, 30)

        send.assert_awaited_once()
        if completed_before_retry:
            assert stored.status == ExecutionStatus.COMPLETED
            assert stored.result == "Done"
        else:
            assert stored.status == ExecutionStatus.FAILED
            assert stored.error_message == "Connection closed"

    @pytest.mark.asyncio
    async def test_lifecycle_lease_uses_canonical_numeric_task_id(
        self, sandbox_manager_with_mock_redis, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        acquire = mocker.patch.object(
            manager._lifecycle_lock, "acquire_owned", return_value="owner-token"
        )
        dispatch_lease, error = await manager._acquire_task_lifecycle_lease("0012345")
        assert error is None
        await manager._release_task_lifecycle_lease(dispatch_lease)
        cleanup_lease = await manager._try_acquire_task_lifecycle_lease("12345")
        await manager._release_task_lifecycle_lease(cleanup_lease)

        assert [call.args[0] for call in acquire.call_args_list] == [
            "task-lifecycle:12345",
            "task-lifecycle:12345",
        ]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("wait_for_lock", [False, True])
    async def test_cancelled_lease_acquisition_releases_late_owner(
        self, sandbox_manager_with_mock_redis, mocker, wait_for_lock
    ):
        manager = sandbox_manager_with_mock_redis
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        resume = Event()

        def acquire_owned(lock_name, ttl):
            loop.call_soon_threadsafe(entered.set)
            if not resume.wait(timeout=3):
                raise AssertionError("Timed out waiting to complete Redis acquisition")
            return "owner-token"

        mocker.patch.object(
            manager._lifecycle_lock, "acquire_owned", side_effect=acquire_owned
        )
        release = mocker.patch.object(manager._lifecycle_lock, "release_owned")
        acquire = (
            manager._acquire_task_lifecycle_lease
            if wait_for_lock
            else manager._try_acquire_task_lifecycle_lease
        )
        acquisition = asyncio.create_task(acquire("12345"))
        try:
            await asyncio.wait_for(entered.wait(), timeout=2)
            acquisition.cancel()
            await asyncio.sleep(0)
            assert not acquisition.done()
            acquisition.cancel()
            await asyncio.sleep(0)
        finally:
            resume.set()

        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(acquisition, timeout=2)
        release.assert_called_once_with("task-lifecycle:12345", "owner-token")

    @pytest.mark.asyncio
    async def test_get_execution_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client, sample_execution
    ):
        """Test returns execution when found."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = json.dumps(sample_execution.to_dict())

        execution = await manager.get_execution("12345", subtask_id=1)

        assert execution is not None
        assert execution.sandbox_id == "12345"

    @pytest.mark.asyncio
    async def test_get_execution_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns None when not found."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        execution = await manager.get_execution("12345", subtask_id=999)

        assert execution is None

    # ----- list_executions Tests -----

    @pytest.mark.asyncio
    async def test_list_executions_success(
        self, sandbox_manager_with_mock_redis, mock_redis_client, sample_execution
    ):
        """Test returns list of executions."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hgetall.return_value = {
            "__sandbox__": "{}",  # Should be skipped
            "1": json.dumps(sample_execution.to_dict()),
        }

        executions, error = await manager.list_executions("12345")

        assert error is None
        assert len(executions) == 1

    @pytest.mark.asyncio
    async def test_list_executions_sandbox_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns error for non-existent sandbox."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hgetall.return_value = {}

        # Use a valid numeric sandbox_id
        executions, error = await manager.list_executions("99999")

        assert "not found" in error

    # ----- Redis Operation Tests (via Repository) -----

    def test_save_sandbox_success(
        self, sandbox_manager_with_mock_redis, mock_redis_client, sample_sandbox
    ):
        """Test successful sandbox save to Redis via repository."""
        manager = sandbox_manager_with_mock_redis

        result = manager._repository.save_sandbox(sample_sandbox)

        assert result is True
        mock_redis_client.hset.assert_called()
        mock_redis_client.expire.assert_called()
        mock_redis_client.zadd.assert_called()

    def test_save_sandbox_persists_activity_and_expiry_timestamps(
        self, sandbox_manager_with_mock_redis, mock_redis_client, sample_sandbox
    ):
        """Sandbox activity timestamps must survive repository reloads for cleanup."""
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.started_at = 1704067210.0
        sample_sandbox.last_activity_at = 1704070800.0
        sample_sandbox.expires_at = 1704072600.0

        result = manager._repository.save_sandbox(sample_sandbox)

        assert result is True
        saved_payload = json.loads(mock_redis_client.hset.call_args.args[2])
        assert saved_payload["started_at"] == sample_sandbox.started_at
        assert saved_payload["last_activity_at"] == sample_sandbox.last_activity_at
        assert saved_payload["expires_at"] == sample_sandbox.expires_at

    def test_save_sandbox_missing_task_id(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns False without task_id in metadata."""
        from executor_manager.models.sandbox import Sandbox, SandboxStatus

        manager = sandbox_manager_with_mock_redis

        sandbox = Sandbox(
            sandbox_id="test",
            container_name="test-container",
            shell_type="ClaudeCode",
            status=SandboxStatus.PENDING,
            user_id=100,
            user_name="testuser",
            metadata={},  # No task_id
        )

        result = manager._repository.save_sandbox(sandbox)

        assert result is False

    def test_load_sandbox_success(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
    ):
        """Test successful sandbox load from Redis via repository."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data

        sandbox = manager._repository.load_sandbox("12345")

        assert sandbox is not None
        assert sandbox.sandbox_id == "12345"
        assert sandbox.container_name == "wegent-task-testuser-12345"

    def test_load_sandbox_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns None when not found via repository."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        sandbox = manager._repository.load_sandbox("nonexistent")

        assert sandbox is None

    def test_save_execution_success(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_execution,
        mocker,
    ):
        """Test successful execution save via repository."""
        manager = sandbox_manager_with_mock_redis

        result = manager._repository.save_execution(sample_execution)

        assert result is True
        mock_redis_client.hset.assert_called()

    def test_save_execution_does_not_update_zset(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_execution,
        mocker,
    ):
        """Execution status updates refresh the hash TTL without extending GC activity."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.reset_mock()

        result = manager._repository.save_execution(sample_execution)

        assert result is True
        mock_redis_client.hset.assert_called()
        mock_redis_client.expire.assert_called()
        # ZSet should NOT be updated for status updates
        mock_redis_client.zadd.assert_not_called()

    def test_load_execution_success(
        self, sandbox_manager_with_mock_redis, mock_redis_client, sample_execution
    ):
        """Test successful execution load via repository."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = json.dumps(sample_execution.to_dict())

        execution = manager._repository.load_execution(task_id=12345, subtask_id=1)

        assert execution is not None
        assert execution.execution_id == sample_execution.execution_id

    def test_load_execution_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns None when not found via repository."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        execution = manager._repository.load_execution(task_id=12345, subtask_id=999)

        assert execution is None

    def test_dict_to_execution_conversion(
        self, sandbox_manager_with_mock_redis, sample_execution
    ):
        """Test dictionary to Execution object conversion."""
        manager = sandbox_manager_with_mock_redis
        exec_dict = sample_execution.to_dict()

        execution = manager._repository._dict_to_execution(exec_dict)

        assert execution.execution_id == sample_execution.execution_id
        assert execution.sandbox_id == sample_execution.sandbox_id
        assert execution.prompt == sample_execution.prompt

    def test_check_container_health_success(
        self, sandbox_manager_with_mock_redis, mocker
    ):
        """Test returns True for healthy container."""
        manager = sandbox_manager_with_mock_redis
        mock_response = MagicMock()
        mock_response.status_code = 200
        mocker.patch("httpx.get", return_value=mock_response)

        result = manager._health_checker.check_health_sync("http://localhost:10001")

        assert result is True

    def test_check_container_health_failure(
        self, sandbox_manager_with_mock_redis, mocker
    ):
        """Test returns False for unhealthy container."""
        manager = sandbox_manager_with_mock_redis
        mocker.patch("httpx.get", side_effect=Exception("Connection refused"))

        result = manager._health_checker.check_health_sync("http://localhost:10001")

        assert result is False

    # ----- Background Task Tests -----

    # ----- Background Task Tests -----

    @pytest.mark.asyncio
    async def test_check_heartbeats_detects_dead_executor(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test heartbeat check detects dead executors."""
        manager = sandbox_manager_with_mock_redis

        # Create async mock Redis client for repository async methods
        mock_async_redis = MagicMock()
        mock_async_redis.ping = AsyncMock(return_value=True)
        mock_async_redis.zrange = AsyncMock(return_value=["12345"])
        mock_async_redis.hget = AsyncMock(return_value=sample_sandbox_redis_data)

        # Mock the async client getter to return our async mock
        mocker.patch.object(
            manager._repository,
            "_get_async_client",
            new_callable=AsyncMock,
            return_value=mock_async_redis,
        )

        mock_heartbeat = MagicMock()
        # Mock async methods used by _check_heartbeats
        mock_heartbeat.check_heartbeat = AsyncMock(return_value=False)
        mock_heartbeat.get_last_heartbeat = AsyncMock(
            return_value=1704067000.0  # Has last heartbeat
        )
        mocker.patch(
            "executor_manager.services.sandbox.manager.get_heartbeat_manager",
            return_value=mock_heartbeat,
        )

        handle_timeout = mocker.patch.object(
            manager, "_handle_heartbeat_timeout", new_callable=AsyncMock
        )

        await manager._check_heartbeats()

        handle_timeout.assert_awaited_once_with("12345")

    @pytest.mark.asyncio
    async def test_check_heartbeats_detects_dead_with_expired_heartbeat_key(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_metadata,
        mocker,
    ):
        """Test heartbeat check detects dead executor even when heartbeat key expired."""
        manager = sandbox_manager_with_mock_redis

        # Create sandbox data with old created_at (older than grace period)
        old_created_at = 1704067200.0  # Much older than 60s grace period
        last_activity = old_created_at + 100
        old_sandbox_data = json.dumps(
            {
                "sandbox_id": "12345",
                "container_name": "wegent-task-testuser-12345",
                "base_url": "http://localhost:10001",
                "status": "running",
                "created_at": old_created_at,
                "last_activity_at": last_activity,
                "shell_type": "ClaudeCode",
                "user_id": 100,
                "user_name": "testuser",
                "metadata": sample_sandbox_metadata,
            }
        )

        # Create async mock Redis client for repository async methods
        mock_async_redis = MagicMock()
        mock_async_redis.ping = AsyncMock(return_value=True)
        mock_async_redis.zrange = AsyncMock(return_value=["12345"])
        mock_async_redis.hget = AsyncMock(return_value=old_sandbox_data)

        # Mock the async client getter to return our async mock
        mocker.patch.object(
            manager._repository,
            "_get_async_client",
            new_callable=AsyncMock,
            return_value=mock_async_redis,
        )

        mock_heartbeat = MagicMock()
        # Mock async methods used by _check_heartbeats
        mock_heartbeat.check_heartbeat = AsyncMock(return_value=False)
        mock_heartbeat.get_last_heartbeat = AsyncMock(
            return_value=None  # Key expired from Redis!
        )
        mocker.patch(
            "executor_manager.services.sandbox.manager.get_heartbeat_manager",
            return_value=mock_heartbeat,
        )

        handle_timeout = mocker.patch.object(
            manager, "_handle_heartbeat_timeout", new_callable=AsyncMock
        )

        await manager._check_heartbeats()

        handle_timeout.assert_awaited_once_with("12345")

    @pytest.mark.asyncio
    async def test_check_heartbeats_respects_grace_period(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_metadata,
        mocker,
    ):
        """Test heartbeat check respects grace period for new sandboxes."""
        import time

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrange.return_value = ["12345"]

        # Create sandbox data with recent created_at (within grace period)
        current_time = time.time()
        recent_sandbox_data = json.dumps(
            {
                "sandbox_id": "12345",
                "container_name": "wegent-task-testuser-12345",
                "base_url": "http://localhost:10001",
                "created_at": current_time
                - 10,  # Only 10s old, within 30s grace period
                "shell_type": "ClaudeCode",
                "user_id": 100,
                "user_name": "testuser",
                "metadata": sample_sandbox_metadata,
            }
        )
        mock_redis_client.hget.return_value = recent_sandbox_data

        mock_heartbeat = MagicMock()
        # Mock async methods used by _check_heartbeats
        mock_heartbeat.check_heartbeat = AsyncMock(
            return_value=False
        )  # No heartbeat yet
        mock_heartbeat.get_last_heartbeat = AsyncMock(return_value=None)
        mocker.patch(
            "executor_manager.services.sandbox.manager.get_heartbeat_manager",
            return_value=mock_heartbeat,
        )

        # Mock _handle_executor_dead
        mock_handle_dead = mocker.patch.object(
            manager, "_handle_executor_dead", new_callable=AsyncMock
        )

        await manager._check_heartbeats()

        # Should NOT detect dead executor - within grace period
        mock_handle_dead.assert_not_called()

    @pytest.mark.asyncio
    async def test_check_heartbeats_skips_optional_unavailable_monitoring(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """A sandbox that could not bind heartbeat relies on request-time health."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.status = SandboxStatus.RUNNING
        sample_sandbox.metadata["heartbeat_monitoring"] = "unavailable"
        mocker.patch.object(
            manager._repository,
            "get_active_sandbox_ids_async",
            new_callable=AsyncMock,
            return_value=["12345"],
        )
        mocker.patch.object(
            manager._repository,
            "load_sandbox_async",
            new_callable=AsyncMock,
            return_value=sample_sandbox,
        )
        heartbeat = MagicMock()
        heartbeat.check_heartbeat = AsyncMock(return_value=False)
        mocker.patch(
            "executor_manager.services.sandbox.manager.get_heartbeat_manager",
            return_value=heartbeat,
        )
        timeout = mocker.patch.object(
            manager,
            "_handle_heartbeat_timeout",
            new_callable=AsyncMock,
        )

        await manager._check_heartbeats()

        heartbeat.check_heartbeat.assert_not_awaited()
        timeout.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_heartbeat_timeout_preserves_healthy_runtime(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """A missing heartbeat alone must not delete a healthy runtime."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.status = SandboxStatus.RUNNING
        sample_sandbox.base_url = "http://sandbox:8080"
        lease = MagicMock()
        mocker.patch.object(
            manager,
            "_try_acquire_task_lifecycle_lease",
            new_callable=AsyncMock,
            return_value=lease,
        )
        mocker.patch.object(
            manager._repository,
            "load_sandbox_async",
            new_callable=AsyncMock,
            return_value=sample_sandbox,
        )
        heartbeat = MagicMock()
        heartbeat.check_heartbeat = AsyncMock(return_value=False)
        heartbeat.get_last_heartbeat = AsyncMock(return_value=None)
        mocker.patch(
            "executor_manager.services.sandbox.manager.get_heartbeat_manager",
            return_value=heartbeat,
        )
        mocker.patch.object(
            manager,
            "_check_container_health",
            new_callable=AsyncMock,
            return_value=True,
        )
        handle_dead = mocker.patch.object(
            manager,
            "_handle_executor_dead",
            new_callable=AsyncMock,
        )
        release = mocker.patch.object(
            manager,
            "_release_task_lifecycle_lease",
            new_callable=AsyncMock,
        )

        await manager._handle_heartbeat_timeout("12345")

        handle_dead.assert_not_awaited()
        release.assert_awaited_once_with(lease)

    @pytest.mark.asyncio
    async def test_heartbeat_timeout_rechecks_unavailable_monitoring_under_lease(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """An in-flight heartbeat check must honor the latest monitoring state."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.status = SandboxStatus.RUNNING
        sample_sandbox.metadata["heartbeat_monitoring"] = "unavailable"
        lease = MagicMock()
        mocker.patch.object(
            manager,
            "_try_acquire_task_lifecycle_lease",
            new_callable=AsyncMock,
            return_value=lease,
        )
        mocker.patch.object(
            manager._repository,
            "load_sandbox_async",
            new_callable=AsyncMock,
            return_value=sample_sandbox,
        )
        heartbeat = MagicMock()
        heartbeat.check_heartbeat = AsyncMock(return_value=False)
        mocker.patch(
            "executor_manager.services.sandbox.manager.get_heartbeat_manager",
            return_value=heartbeat,
        )
        check_health = mocker.patch.object(
            manager,
            "_check_container_health",
            new_callable=AsyncMock,
        )
        handle_dead = mocker.patch.object(
            manager,
            "_handle_executor_dead",
            new_callable=AsyncMock,
        )
        release = mocker.patch.object(
            manager,
            "_release_task_lifecycle_lease",
            new_callable=AsyncMock,
        )

        await manager._handle_heartbeat_timeout("12345")

        heartbeat.check_heartbeat.assert_not_awaited()
        check_health.assert_not_awaited()
        handle_dead.assert_not_awaited()
        release.assert_awaited_once_with(lease)

    @pytest.mark.asyncio
    async def test_heartbeat_timeout_deletes_only_unhealthy_runtime(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
    ):
        """A runtime is deleted only after heartbeat and health both fail."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        sample_sandbox.status = SandboxStatus.RUNNING
        sample_sandbox.base_url = "http://sandbox:8080"
        sample_sandbox.last_activity_at = 1704067000.0
        lease = MagicMock()
        lease.lost = asyncio.Event()
        mocker.patch.object(
            manager,
            "_try_acquire_task_lifecycle_lease",
            new_callable=AsyncMock,
            return_value=lease,
        )
        mocker.patch.object(
            manager._repository,
            "load_sandbox_async",
            new_callable=AsyncMock,
            return_value=sample_sandbox,
        )
        heartbeat = MagicMock()
        heartbeat.check_heartbeat = AsyncMock(return_value=False)
        heartbeat.get_last_heartbeat = AsyncMock(return_value=None)
        mocker.patch(
            "executor_manager.services.sandbox.manager.get_heartbeat_manager",
            return_value=heartbeat,
        )
        mocker.patch.object(
            manager,
            "_check_container_health",
            new_callable=AsyncMock,
            return_value=False,
        )
        handle_dead = mocker.patch.object(
            manager,
            "_handle_executor_dead",
            new_callable=AsyncMock,
        )
        release = mocker.patch.object(
            manager,
            "_release_task_lifecycle_lease",
            new_callable=AsyncMock,
        )

        await manager._handle_heartbeat_timeout("12345")

        handle_dead.assert_awaited_once_with(sample_sandbox, lease)
        release.assert_awaited_once_with(lease)

    @pytest.mark.asyncio
    async def test_heartbeat_timeout_skips_when_lifecycle_lock_is_busy(
        self,
        sandbox_manager_with_mock_redis,
        mocker,
    ):
        """Another replica's lifecycle operation blocks destructive cleanup."""
        manager = sandbox_manager_with_mock_redis
        mocker.patch.object(
            manager,
            "_try_acquire_task_lifecycle_lease",
            new_callable=AsyncMock,
            return_value=None,
        )
        load = mocker.patch.object(
            manager._repository,
            "load_sandbox_async",
            new_callable=AsyncMock,
        )

        await manager._handle_heartbeat_timeout("12345")

        load.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("delete_status", "revoked", "lease_lost", "storage_failure"),
        [
            ("success", True, False, None),
            ("success", False, False, None),
            ("failed", False, False, None),
            ("success", False, True, None),
            ("success", False, False, "sandbox_write"),
            ("success", False, False, "execution_read"),
            ("success", False, False, "execution_write"),
        ],
    )
    async def test_handle_executor_dead_terminates_sandbox(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        delete_status,
        revoked,
        lease_lost,
        storage_failure,
    ):
        """Test marks sandbox as failed and cleans up when executor dies."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mock_redis_client.hgetall.return_value = {"__sandbox__": "{}"}
        sandbox = manager._repository.load_sandbox("12345")
        lease = SimpleNamespace(
            lock_name="task-lifecycle:12345", owner_token="owner", lost=asyncio.Event()
        )
        save = mocker.patch.object(
            manager._repository,
            "save_sandbox",
            return_value=storage_failure != "sandbox_write",
        )
        from executor_manager.models.sandbox import Execution, ExecutionStatus

        pending = Execution.create(
            sandbox.sandbox_id, "work", {"task_id": 12345, "subtask_id": 1}
        )
        mocker.patch.object(
            manager._repository,
            "list_executions",
            return_value=(
                ([], "Redis unavailable")
                if storage_failure == "execution_read"
                else ([pending], None)
            ),
        )
        persist_execution = mocker.patch.object(
            manager._repository,
            "save_execution",
            return_value=storage_failure != "execution_write",
        )

        # Mock ExecutorDispatcher to avoid actual Docker calls
        mock_executor = MagicMock()

        def delete_container(_name, *, can_delete):
            assert can_delete()
            if lease_lost:
                lease.lost.set()
            return {"status": delete_status, "container_id": "a" * 64}

        mock_executor.delete_executor.side_effect = delete_container
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )
        revoke = mocker.patch.object(
            manager._repository, "revoke_executor_binding", return_value=revoked
        )
        untrack = mocker.patch.object(manager._repository, "remove_from_active_set")
        await manager._handle_executor_dead(sandbox, lease)

        assert save.call_args.args[0].status is SandboxStatus.FAILED
        assert save.call_args.kwargs["lease_owner"] == ("task-lifecycle:12345", "owner")
        if storage_failure not in {"sandbox_write", "execution_read"}:
            assert (
                persist_execution.call_args.kwargs["expected_status"]
                is ExecutionStatus.PENDING
            )
            assert pending.status is ExecutionStatus.FAILED
        else:
            persist_execution.assert_not_called()
        untrack.assert_not_called()
        if storage_failure:
            mock_executor.delete_executor.assert_not_called()
            revoke.assert_not_called()
            return
        mock_executor.delete_executor.assert_called_once_with(
            sandbox.container_name, can_delete=mocker.ANY
        )
        assert revoke.call_count == int(delete_status == "success" and not lease_lost)

    @pytest.mark.asyncio
    async def test_heartbeat_cleanup_leaves_replacement_untouched(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        lease = MagicMock(lock_name="task-lifecycle:12345", owner_token="stale")
        lease.lost.is_set.return_value = False
        save = mocker.patch.object(
            manager._repository, "save_sandbox", return_value=False
        )
        list_executions = mocker.patch.object(manager._repository, "list_executions")
        dispatcher = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        )

        await manager._handle_executor_dead(sample_sandbox, lease)

        assert save.call_args.kwargs["lease_owner"] == ("task-lifecycle:12345", "stale")
        list_executions.assert_not_called()
        dispatcher.assert_not_called()

    async def test_sandbox_gc_stops_before_next_task_after_losing_its_lease(
        self, sandbox_manager_with_mock_redis: SandboxManager, mocker: MockerFixture
    ) -> None:
        manager = sandbox_manager_with_mock_redis
        lock = mocker.Mock()
        mocker.patch.object(manager, "_lifecycle_lock", lock)
        lock.acquire_owned.return_value = "collector-owner"
        lock.renew_owned.side_effect = [True, False]
        mocker.patch.object(
            manager._repository,
            "get_expired_sandbox_ids",
            return_value=["12345", "67890"],
        )
        started = asyncio.Event()
        holder = {}

        async def wait_while_archiving(interval: float) -> None:
            assert interval == 100
            await started.wait()

        async def terminate_first(task_id: str) -> None:
            started.set()
            await holder["lease"].lost.wait()

        renewal = manager._renew_task_lifecycle_lease

        async def observe_lease(lease: _TaskLifecycleLease, ttl_seconds: int) -> None:
            holder["lease"] = lease
            await renewal(lease, ttl_seconds)

        mocker.patch.object(
            manager, "_renew_task_lifecycle_lease", side_effect=observe_lease
        )
        mocker.patch(
            "executor_manager.services.sandbox.manager.asyncio.sleep",
            new=wait_while_archiving,
        )
        terminate = mocker.patch.object(
            manager, "_terminate_expired_sandbox", side_effect=terminate_first
        )

        await asyncio.wait_for(manager._collect_expired_sandboxes(), timeout=2)

        terminate.assert_awaited_once_with("12345")
        lock_name = f"sandbox_gc:{manager._repository.active_sandboxes_zset}"
        assert (
            lock.renew_owned.call_args_list
            == [mocker.call(lock_name, "collector-owner", 300)] * 2
        )
        lock.release_owned.assert_called_once_with(lock_name, "collector-owner")

    @pytest.mark.parametrize("became_active", [False, True])
    async def test_collect_expired_sandboxes_terminates_old(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        sample_sandbox,
        became_active: bool,
    ):
        """Test terminates sandboxes older than 24 hours."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        sample_sandbox.last_activity_at = time.time() - (
            0 if became_active else manager._config.timeout.redis_ttl + 60
        )

        # Mock repository.load_sandbox to return a sandbox
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mock_archive = mocker.patch.object(
            manager,
            "_archive_before_terminate",
            new_callable=AsyncMock,
            return_value=True,
        )

        # Mock termination after the final lifecycle check.
        mock_terminate = mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            new_callable=AsyncMock,
            return_value={"deleted": True},
        )

        await manager._collect_expired_sandboxes()

        if became_active:
            mock_archive.assert_not_awaited()
            mock_terminate.assert_not_awaited()
            return

        mock_terminate.assert_awaited_once_with(
            "12345", mocker.ANY, sample_sandbox, None
        )

    @pytest.mark.asyncio
    async def test_collect_expired_sandboxes_retries_orphan_revocation(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """An absent runtime stays indexed until its callback binding is revoked."""
        manager = sandbox_manager_with_mock_redis
        mocker.patch(
            "executor_manager.services.sandbox.manager.EXECUTOR_DISPATCHER_MODE",
            "local",
        )
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        mock_redis_client.hget.return_value = None
        mock_redis_client.zscore.return_value = 1.0
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.hget.return_value = None
        mock_executor = MagicMock()
        owner = {
            "executor_name": "removed-runtime",
            "container_id": "a" * 64,
            "callback_token_digest": "b" * 64,
        }
        mock_redis_client.get.side_effect = lambda key: (
            json.dumps(owner) if key == "sandbox_executor:12345:owner" else None
        )
        mock_executor.delete_executor_by_task_id.side_effect = [
            {"status": "success"},
            {"status": "not_found"},
        ]
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )
        revoke = mocker.patch.object(
            manager._repository, "revoke_executor_binding", side_effect=[None, True]
        )

        await manager._collect_expired_sandboxes()

        pipe.execute.assert_not_called()
        revoke.assert_called_once_with(
            12345,
            expected_executor_name="removed-runtime",
            expected_callback_token="",
            expected_container_id="a" * 64,
            expect_missing=False,
            sandbox=True,
            lease_owner=mocker.ANY,
        )
        await manager._collect_expired_sandboxes()
        assert mock_executor.delete_executor_by_task_id.call_count == 2
        mock_executor.delete_executor_by_task_id.assert_called_with(
            "12345", sandbox_only=True, can_delete=mocker.ANY
        )
        pipe.zrem.assert_called_with("wegent-sandbox:active", "12345")
        pipe.execute.assert_called_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("docker_status", [None, "running", "error", "not_found"])
    async def test_orphan_cleanup_uses_the_binding_observed_before_removal(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker, docker_status
    ):
        manager = sandbox_manager_with_mock_redis
        mocker.patch(
            "executor_manager.services.sandbox.manager.EXECUTOR_DISPATCHER_MODE",
            "docker" if docker_status else "local",
        )
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        mock_redis_client.zscore.return_value = 1.0
        record = {
            "executor_name": "runtime",
            "callback_token": "old",
            "container_id": "a" * 64,
        }
        mock_redis_client.get.return_value = json.dumps(record)
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value

        def delete_and_replace(*args, **kwargs):
            mock_redis_client.get.return_value = json.dumps(
                {**record, "callback_token": "new", "container_id": "b" * 64}
            )
            return {"status": "success"}

        executor.delete_executor_by_task_id.side_effect = delete_and_replace
        executor.get_container_status.return_value = {"status": docker_status}
        revoke = mocker.patch.object(
            manager._repository, "revoke_executor_binding", return_value=False
        )

        await manager._collect_expired_sandboxes()

        if docker_status:
            executor.get_container_status.assert_called_once_with("a" * 64, timeout=10)
            executor.delete_executor_by_task_id.assert_not_called()
        if docker_status in {"running", "error"}:
            revoke.assert_not_called()
            mock_redis_client.zrem.assert_not_called()
            return
        revoke.assert_called_once_with(
            12345,
            expected_executor_name="runtime",
            expected_callback_token="old",
            expected_container_id="a" * 64,
            expect_missing=False,
            sandbox=True,
            lease_owner=mocker.ANY,
        )
        mock_redis_client.zrem.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "condition",
        [
            "new_session",
            "busy",
            "lookup_failed",
            "new_activity",
            "untracked",
            "lease_lost",
        ],
    )
    async def test_collect_expired_sandboxes_skips_orphan_during_activation(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        condition,
    ):
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        mock_redis_client.hget.return_value = None
        if condition == "new_session":
            mock_redis_client.hget.side_effect = [None, sample_sandbox_redis_data]
        elif condition == "lookup_failed":
            mock_redis_client.hget.side_effect = [None, OSError("Redis unavailable")]
        elif condition == "new_activity":
            mock_redis_client.zscore.return_value = time.time()
        elif condition == "busy":
            mocker.patch.object(
                manager, "_try_acquire_task_lifecycle_lease", return_value=None
            )
        elif condition == "lease_lost":
            mock_redis_client.zscore.return_value = 1.0
            renew = mocker.patch.object(
                manager._lifecycle_lock, "renew_owned", return_value=False
            )
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value

        await manager._collect_expired_sandboxes()

        executor.delete_executor_by_task_id.assert_not_called()
        mock_redis_client.zrem.assert_not_called()
        if condition == "untracked":
            mock_redis_client.zscore.assert_called_once_with(
                manager._repository.active_sandboxes_zset, "12345"
            )
        elif condition == "lease_lost":
            renew.assert_called_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("supports_label_lookup", [False, True])
    async def test_collect_expired_sandboxes_keeps_orphan_when_delete_fails(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        mocker,
        supports_label_lookup,
    ):
        """A failed orphan delete keeps the entry so the next GC retries."""
        from executor_manager.executors.base import Executor

        manager = sandbox_manager_with_mock_redis
        mocker.patch(
            "executor_manager.services.sandbox.manager.EXECUTOR_DISPATCHER_MODE",
            "local",
        )
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        mock_redis_client.hget.return_value = None
        mock_redis_client.zscore.return_value = 1.0
        mock_executor = MagicMock()
        if supports_label_lookup:
            mock_executor.delete_executor_by_task_id.return_value = {
                "status": "failed",
                "error_msg": "api unavailable",
            }
        else:
            mock_executor.delete_executor_by_task_id.side_effect = (
                Executor.delete_executor_by_task_id.__get__(mock_executor)
            )
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )
        revoke = mocker.spy(manager._repository, "revoke_executor_binding")

        await manager._collect_expired_sandboxes()

        mock_executor.delete_executor_by_task_id.assert_called_once_with(
            "12345", sandbox_only=True, can_delete=mocker.ANY
        )
        revoke.assert_not_called()
        mock_redis_client.zrem.assert_not_called()
        mock_redis_client.pipeline.assert_not_called()

    @pytest.mark.asyncio
    async def test_gc_preserves_index_when_sandbox_disappears_during_archiving(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        mocker.patch.object(
            manager._repository, "load_sandbox", side_effect=[sample_sandbox, None]
        )
        mocker.patch.object(manager, "_archive_before_terminate", return_value=True)
        remove = mocker.patch.object(manager._repository, "remove_from_active_set")
        terminate = mocker.patch.object(manager, "_terminate_sandbox_locked")

        await manager._terminate_expired_sandbox("12345")

        remove.assert_not_called()
        terminate.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_collect_expired_sandboxes_defers_when_archive_fails(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox,
        mocker,
    ):
        """Keep the sandbox for a retry instead of losing an unarchived workspace."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        sample_sandbox.last_activity_at = time.time() - 25 * 3600
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            new_callable=AsyncMock,
            return_value=_SandboxArchiveOutcome.FAILED,
        )
        mock_terminate = mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            new_callable=AsyncMock,
            return_value={"deleted": True},
        )

        await manager._collect_expired_sandboxes()

        mock_terminate.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "pending_docker, disabled",
        [(None, False), (True, False), (True, True)],
    )
    async def test_collect_expired_sandboxes_deletes_after_archive_grace(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox,
        mocker,
        pending_docker,
        disabled,
    ):
        """A broken archive must not pin the Pod forever."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        sample_sandbox.last_activity_at = time.time() - 100 * 3600
        mocker.patch(
            "executor_manager.services.sandbox.manager.EXECUTOR_DISPATCHER_MODE",
            "docker" if pending_docker else "local",
        )
        if pending_docker is not None:
            from executor_manager.models.sandbox import SandboxStatus

            sample_sandbox.status = SandboxStatus.PENDING
            if disabled:
                # Explicit disable still applies to an already submitted runtime.
                sample_sandbox.container_name = "submitted-docker-runtime"
            mocker.patch(
                "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
            )
            mocker.patch.object(
                manager,
                "_sandbox_cleanup_binding",
                return_value={"container_id": "a" * 64},
            )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            new_callable=AsyncMock,
            return_value=(
                _SandboxArchiveOutcome.DISABLED
                if disabled
                else _SandboxArchiveOutcome.FAILED
            ),
        )
        mock_terminate = mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            new_callable=AsyncMock,
            return_value={"deleted": True},
        )

        await manager._collect_expired_sandboxes()

        if pending_docker and not disabled:
            mock_terminate.assert_not_awaited()
        else:
            mock_terminate.assert_awaited_once_with(
                "12345", mocker.ANY, sample_sandbox, None
            )

    async def test_gc_handoff_does_not_start_another_archive(
        self,
        sandbox_manager_with_mock_redis: SandboxManager,
        sample_sandbox: Sandbox,
        mocker: MockerFixture,
    ) -> None:
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.last_activity_at = time.time() - 100 * 3600
        acquire = mocker.patch.object(
            manager, "_acquire_lifecycle_owner", side_effect=["task-owner", None]
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        started = asyncio.Event()
        finish = asyncio.Event()

        async def archive(_sandbox: Sandbox) -> bool:
            started.set()
            await finish.wait()
            return False

        archive_mock = mocker.patch.object(
            manager, "_archive_before_terminate", side_effect=archive
        )
        original = asyncio.create_task(manager._terminate_expired_sandbox("12345"))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            await manager._terminate_expired_sandbox("12345")
            archive_mock.assert_awaited_once_with(sample_sandbox)
            assert acquire.call_args_list == [
                mocker.call("sandbox-gc-task:12345", 300),
                mocker.call("sandbox-gc-task:12345", 300),
            ]
        finally:
            finish.set()
            await asyncio.wait_for(original, timeout=2)

    @pytest.mark.parametrize(
        "docker_status, session_name",
        [
            ("not_found", "submitted"),
            ("not_found", "provisional"),
            ("not_found", "different"),
            ("exited", "provisional"),
            ("error", "provisional"),
        ],
    )
    async def test_gc_checks_bound_docker_id_after_archive_failure(
        self,
        sandbox_manager_with_mock_redis: SandboxManager,
        sample_sandbox: Sandbox,
        mocker: MockerFixture,
        docker_status: str,
        session_name: str,
    ) -> None:
        manager = sandbox_manager_with_mock_redis
        sandbox = sample_sandbox
        if session_name != "submitted":
            from executor_manager.models.sandbox import SandboxStatus

            sandbox.status = SandboxStatus.PENDING
            sandbox.container_name = (
                sandbox.provisional_container_name(
                    sandbox.sandbox_id, sandbox.user_name
                )
                if session_name == "provisional"
                else "another-submitted-runtime"
            )
        sandbox.last_activity_at = time.time() - 4 * manager._config.timeout.redis_ttl
        container_id = "a" * 64
        binding = {
            "container_id": container_id,
            "executor_name": (
                sandbox.container_name
                if session_name == "submitted"
                else "submitted-docker-runtime"
            ),
        }
        mocker.patch(
            "executor_manager.services.sandbox.manager.EXECUTOR_DISPATCHER_MODE",
            "docker",
        )
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor"
        ).return_value
        executor.get_container_status.return_value = {"status": docker_status}
        mocker.patch.object(manager, "_sandbox_cleanup_binding", return_value=binding)
        mocker.patch.object(manager._repository, "load_sandbox", return_value=sandbox)
        mocker.patch.object(
            manager._repository,
            "get_sandbox_activity_score",
            return_value=sandbox.last_activity_at,
        )
        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            return_value=_SandboxArchiveOutcome.FAILED,
        )
        extend = mocker.patch.object(manager._repository, "extend_session_hash_ttl")
        revoke = mocker.patch.object(
            manager._repository, "revoke_executor_binding", return_value=True
        )
        remove = mocker.patch.object(manager._repository, "delete_sandbox_if_current")

        await manager._terminate_expired_sandbox(sandbox.sandbox_id)

        if session_name == "different":
            executor.get_container_status.assert_not_called()
        else:
            executor.get_container_status.assert_called_once_with(
                container_id, timeout=10
            )
        executor.delete_executor.assert_not_called()
        executor.delete_executor_by_task_id.assert_not_called()
        if docker_status == "not_found" and session_name != "different":
            extend.assert_not_called()
            assert revoke.call_args.kwargs["expected_container_id"] == container_id
            assert (
                revoke.call_args.kwargs["expected_executor_name"]
                == binding["executor_name"]
            )
            remove.assert_called_once_with(
                sandbox.sandbox_id, sandbox, lease_owner=mocker.ANY
            )
        else:
            extend.assert_called_once()
            revoke.assert_not_called()
            remove.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "change", ["renewed", "replaced", "new_execution", "lookup_failed"]
    )
    async def test_collect_expired_sandboxes_preserves_changed_runtime(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox,
        mocker,
        change,
    ):
        """Renewed or replaced sandboxes must survive an in-progress archive."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        sample_sandbox.last_activity_at = time.time() - 25 * 3600
        renewed = copy.copy(sample_sandbox)
        if change == "renewed":
            renewed.last_activity_at = time.time()
        elif change == "replaced":
            renewed.created_at += 1
        elif change == "new_execution":
            mock_redis_client.zscore.return_value = time.time()
        else:
            mock_redis_client.zscore.side_effect = OSError("Redis unavailable")
        mocker.patch.object(
            manager._repository,
            "load_sandbox",
            side_effect=[sample_sandbox, renewed],
        )
        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            new_callable=AsyncMock,
            return_value=_SandboxArchiveOutcome.ARCHIVED,
        )
        mock_terminate = mocker.patch.object(
            manager,
            "_terminate_sandbox_locked",
            new_callable=AsyncMock,
            return_value={"deleted": True},
        )

        await manager._collect_expired_sandboxes()

        mock_terminate.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("body", "deleted", "archived"),
        [
            (
                {"success": True, "archive": {"storageKey": "archive.tar.gz"}},
                True,
                True,
            ),
            ({"success": True, "archive": None}, True, False),
            ({"success": True, "archive": {"storageKey": True}}, False, False),
            ({"success": True, "archive": {"storageKey": "  "}}, False, False),
            ({"success": True}, False, False),
            ({"archive": None}, False, False),
            ({"detail": "workspace_archive_disabled"}, False, False),
        ],
    )
    async def test_cleanup_distinguishes_empty_sandbox_from_written_backup(
        self,
        sandbox_manager_with_mock_redis,
        sample_sandbox,
        mocker,
        body,
        deleted,
        archived,
    ):
        manager = sandbox_manager_with_mock_redis
        sample_sandbox.executor_namespace = "wb-plat-ide"
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        executor = mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
        ).return_value
        executor.delete_executor.return_value = {"status": "success"}
        response = httpx.Response(
            409 if "detail" in body else 200,
            json=body,
            request=httpx.Request("POST", "http://backend"),
        )
        client = MagicMock()
        client.post = AsyncMock(return_value=response)
        client.__aenter__ = AsyncMock(return_value=client)
        client.__aexit__ = AsyncMock(return_value=None)
        mocker.patch(
            "executor_manager.services.sandbox.manager.httpx.AsyncClient",
            return_value=client,
        )

        result = await manager.cleanup_sandbox_by_task_id(task_id=12345)

        assert result["deleted"] is deleted
        assert result["archived"] is archived
        if not deleted:
            assert result["reason"] == "archive_failed"
            executor.delete_executor.assert_not_called()

        url = client.post.await_args.args[0]
        assert url.endswith("/api/internal/workspace-archives/12345/archive-sandbox")
        assert (
            client.post.await_args.kwargs["headers"]["Authorization"]
            == "Bearer archive-test-token"
        )
        assert client.post.await_args.kwargs["json"] == {
            "executor_name": "wegent-task-testuser-12345",
            "executor_namespace": "wb-plat-ide",
        }

    @pytest.mark.asyncio
    async def test_task_cleanup_skips_sandbox_renewed_during_empty_archive(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        renewed = copy.copy(sample_sandbox)
        renewed.last_activity_at += 1
        mocker.patch.object(
            manager._repository,
            "load_sandbox",
            side_effect=[sample_sandbox, sample_sandbox, renewed],
        )
        mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            return_value=_SandboxArchiveOutcome.EMPTY,
        )
        delete = mocker.patch.object(manager, "_delete_task_sandbox")

        result = await manager.cleanup_sandbox_by_task_id(task_id=12345)

        assert result["reason"] == "sandbox_became_active"
        assert result["skipped"] is True
        assert result["archived"] is False
        delete.assert_not_called()

    @pytest.mark.asyncio
    async def test_task_cleanup_defers_archive_until_workspace_upload_finishes(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        mutex = Lock()
        mocker.patch.object(
            manager._lifecycle_lock,
            "acquire_owned",
            side_effect=lambda *_: "owner" if mutex.acquire(blocking=False) else None,
        )
        mocker.patch.object(
            manager._lifecycle_lock,
            "release_owned",
            side_effect=lambda *_: mutex.release(),
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        archive = mocker.patch.object(
            manager,
            "_archive_sandbox_before_cleanup",
            return_value=_SandboxArchiveOutcome.ARCHIVED,
        )
        delete = mocker.patch.object(
            manager, "_delete_task_sandbox", return_value={"deleted": True}
        )

        async with manager.sandbox_workspace_write(sample_sandbox):
            result = await manager.cleanup_sandbox_by_task_id(task_id=12345)
            assert result["reason"] == "lifecycle_busy"
            archive.assert_not_awaited()
            delete.assert_not_called()

        result = await manager.cleanup_sandbox_by_task_id(task_id=12345)
        assert result["deleted"]
        archive.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_poll_reconciles_expired_admission_for_the_same_runtime(
        self, sandbox_manager_with_mock_redis, sample_sandbox, sample_execution, mocker
    ):
        from executor_manager.models.sandbox import ExecutionStatus

        manager = sandbox_manager_with_mock_redis
        sample_execution.metadata.update(
            admission_deadline=time.time() - 1,
            admitted_runtime_created_at=sample_sandbox.created_at,
            admitted_runtime_container=sample_sandbox.container_name,
        )
        mocker.patch.object(
            manager._repository, "load_execution", return_value=sample_execution
        )
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        save = mocker.patch.object(
            manager._repository, "save_execution", return_value=True
        )

        recovered = await manager.get_execution("12345", 1)

        assert recovered.status is ExecutionStatus.FAILED
        assert recovered.execution_id == sample_execution.execution_id
        assert sample_execution.status is ExecutionStatus.PENDING
        save.assert_called_once_with(
            recovered,
            expected_runtime=sample_sandbox,
            expected_status=ExecutionStatus.PENDING,
        )

    # ----- Scheduler Integration Tests -----

    @pytest.mark.asyncio
    async def test_start_scheduler(self, sandbox_manager_with_mock_redis, mocker):
        """Test scheduler starts successfully."""
        manager = sandbox_manager_with_mock_redis

        mock_scheduler_class = mocker.patch(
            "executor_manager.services.sandbox.scheduler.AsyncIOScheduler"
        )
        mock_scheduler_instance = MagicMock()
        mock_scheduler_instance.running = False
        mock_scheduler_class.return_value = mock_scheduler_instance

        await manager.start_scheduler()

        mock_scheduler_instance.start.assert_called_once()

    @pytest.mark.asyncio
    async def test_stop_scheduler(self, sandbox_manager_with_mock_redis, mocker):
        """Test scheduler stops successfully."""
        manager = sandbox_manager_with_mock_redis

        mock_scheduler_class = mocker.patch(
            "executor_manager.services.sandbox.scheduler.AsyncIOScheduler"
        )
        mock_scheduler_instance = MagicMock()
        mock_scheduler_instance.running = False
        mock_scheduler_class.return_value = mock_scheduler_instance

        await manager.start_scheduler()
        mock_scheduler_instance.running = True

        await manager.stop_scheduler()

        mock_scheduler_instance.shutdown.assert_called_once()
