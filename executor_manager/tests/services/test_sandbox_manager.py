# SPDX-FileCopyrightText: 2025 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for SandboxManager service."""

import asyncio
import copy
import json
import time
from threading import Event, Lock
from unittest.mock import AsyncMock, MagicMock, call, patch

import httpx
import pytest

from executor_manager.services.sandbox.manager import _SandboxArchiveOutcome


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
            return_value=(True, "terminated"),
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
            return_value=(True, "terminated"),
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
            return_value=(True, "terminated"),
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
            side_effect=lambda _: copy.copy(current),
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
        assert error == "Sandbox 012345 not found"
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
    async def test_create_sandbox_initializes_workspace_before_restoring_archive(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """Test workspace initialization happens before archive restoration."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None
        call_order = []
        mocker.patch.object(
            manager,
            "_start_sandbox_container",
            new_callable=AsyncMock,
            return_value=None,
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

        assert error is None
        assert sandbox is not None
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
        mocker.patch.object(
            manager,
            "_start_sandbox_container",
            new_callable=AsyncMock,
            return_value=None,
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
        restore.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_create_sandbox_remains_running_when_archive_restore_fails(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """Test archive restore failure does not block a healthy sandbox."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        async def start_container(sandbox):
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

        assert error is None
        assert sandbox.status == SandboxStatus.RUNNING
        assert sandbox.error_message is None
        restore.assert_awaited_once_with(sandbox)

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

        def load_sandbox(sandbox_id):
            return saved_sandboxes.get(str(sandbox_id))

        def save_sandbox(sandbox, *, lease_owner=None, **kwargs):
            if lease_owner is not None:
                assert lease_owner[0] == "task-lifecycle:12345"
            saved_sandboxes[sandbox.sandbox_id] = sandbox
            return True

        start_count = 0
        start_entered = asyncio.Event()
        release_start = asyncio.Event()

        async def start_sandbox(sandbox):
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
    async def test_cold_sandbox_waits_for_required_skills_before_running(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        """A cold sandbox must stay pending until the executor confirms Skills."""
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
        mocker.patch.object(
            manager,
            "_wait_for_container_ready",
            new_callable=AsyncMock,
            return_value="http://sandbox:8080",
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

        error = await manager._start_sandbox_container(sample_sandbox)

        assert error is None
        assert sample_sandbox.status == SandboxStatus.RUNNING
        assert sample_sandbox.metadata["skill_sync_status"] == "ready"
        assert sample_sandbox.metadata["heartbeat_monitoring"] == "active"
        assert (
            sample_sandbox.metadata["synced_skill_fingerprint"] == resolved.fingerprint
        )
        bind.assert_awaited_once_with("http://sandbox:8080", sample_sandbox.sandbox_id)
        sync.assert_awaited_once()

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
    async def test_get_sandbox_not_found(
        self, sandbox_manager_with_mock_redis, mock_redis_client
    ):
        """Test returns None when not found."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = None

        sandbox = await manager.get_sandbox("nonexistent")

        assert sandbox is None

    @pytest.mark.asyncio
    async def test_get_sandbox_health_check_fails(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test stale sandbox metadata is cleared when health check fails."""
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
            side_effect=lambda _: copy.deepcopy(stored),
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
    async def test_cleanup_resumes_metadata_removal_after_container_is_gone(
        self, sandbox_manager_with_mock_redis, sample_sandbox, mocker
    ):
        manager = sandbox_manager_with_mock_redis
        stored = copy.deepcopy(sample_sandbox)

        def persist(sandbox, **kwargs):
            nonlocal stored
            stored = copy.deepcopy(sandbox)
            return True

        mocker.patch.object(
            manager._repository,
            "load_sandbox",
            side_effect=lambda _: copy.deepcopy(stored),
        )
        mocker.patch.object(manager._repository, "save_sandbox", side_effect=persist)
        mocker.patch.object(
            manager._repository, "delete_sandbox_if_current", side_effect=[False, True]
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
        second = await manager.cleanup_sandbox_by_task_id(
            task_id=12345, archive_before_delete=True
        )

        assert first["skipped"] and not first["redis_cleared"]
        assert second["reason"] == "sandbox_metadata_cleared"
        assert stored.cleanup_container_removed and stored.cleanup_archive == "EMPTY"
        callback.assert_awaited_once()
        executor.delete_executor.assert_called_once()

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
    async def test_terminate_sandbox_cleans_redis(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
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

        await manager.terminate_sandbox("12345")

        pipe.zrem.assert_called()
        pipe.delete.assert_called()
        pipe.execute.assert_called_once()

    @pytest.mark.asyncio
    async def test_cleanup_sandbox_by_task_id_deletes_by_label_when_saved_name_is_stale(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test task cleanup removes labeled containers when Redis has a stale name."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.hget.return_value = json.dumps(
            {**json.loads(sample_sandbox_redis_data), "status": "terminating"}
        )
        mock_executor = MagicMock()
        mock_executor.delete_executor.return_value = {
            "status": "unauthorized",
            "error_msg": "stale saved container name",
        }
        loop = asyncio.get_running_loop()

        def delete_by_label(task_id, *, can_delete):
            assert can_delete()
            loop_advanced = Event()
            loop.call_soon_threadsafe(loop_advanced.set)
            assert loop_advanced.wait(2), "Container lookup blocked the event loop"
            return {
                "status": "success",
                "deleted_containers": ["wegent-task-testuser-orphan"],
            }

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

        assert result["deleted"] is True
        assert result["redis_cleared"] is True
        assert result["delete_result"]["deleted_containers"] == [
            "wegent-task-testuser-orphan"
        ]
        mock_executor.delete_executor.assert_called_once_with(
            "wegent-task-testuser-12345", can_delete=mocker.ANY
        )
        mock_executor.delete_executor_by_task_id.assert_called_once_with(
            "12345", can_delete=mocker.ANY
        )
        pipe.zrem.assert_called()
        pipe.delete.assert_called()

    # ----- keep_alive Tests -----

    @pytest.mark.asyncio
    async def test_keep_alive_success(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test successful timeout extension."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )

        sandbox, error = await manager.keep_alive("12345", additional_timeout=600)

        assert error is None
        assert sandbox is not None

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
    async def test_create_execution_success(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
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
            return lease_held

        mocker.patch.object(
            manager._lifecycle_lock, "acquire_owned", side_effect=acquire
        )
        mocker.patch.object(
            manager._lifecycle_lock, "release_owned", side_effect=release
        )
        mocker.patch.object(
            manager._repository, "save_execution", side_effect=save_execution
        )
        mocker.patch.object(
            manager._health_checker, "check_health_sync", return_value=True
        )

        # Mock _run_execution to avoid actual HTTP call
        mocker.patch.object(manager, "_run_execution", new_callable=AsyncMock)

        execution, error = await manager.create_execution(
            sandbox_id="12345", prompt="Test prompt", metadata={"subtask_id": 1}
        )

        assert error is None
        assert execution is not None
        assert execution.prompt == "Test prompt"

    # ----- get_execution Tests -----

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

    def test_save_execution_without_update_activity_does_not_update_zset(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_execution,
        mocker,
    ):
        """Test save_execution with update_activity=False does NOT update ZSet timestamp.

        This is the default behavior for execution status updates (running, failed, completed).
        GC timestamp should only be refreshed for new executions.
        """
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.reset_mock()

        result = manager._repository.save_execution(
            sample_execution, update_activity=False
        )

        assert result is True
        mock_redis_client.hset.assert_called()
        mock_redis_client.expire.assert_called()
        # ZSet should NOT be updated for status updates
        mock_redis_client.zadd.assert_not_called()

    def test_save_execution_with_update_activity_updates_zset(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_execution,
        mocker,
    ):
        """Test save_execution with update_activity=True DOES update ZSet timestamp.

        This should be used when creating new executions or on callback to keep sandbox alive.
        """
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.reset_mock()

        result = manager._repository.save_execution(
            sample_execution, update_activity=True
        )

        assert result is True
        mock_redis_client.hset.assert_called()
        mock_redis_client.expire.assert_called()
        # ZSet SHOULD be updated for new executions
        mock_redis_client.zadd.assert_called_once()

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
    async def test_handle_executor_dead_terminates_sandbox(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
    ):
        """Test marks sandbox as failed and cleans up when executor dies."""
        from executor_manager.models.sandbox import SandboxStatus

        manager = sandbox_manager_with_mock_redis
        mock_redis_client.hget.return_value = sample_sandbox_redis_data
        mock_redis_client.hgetall.return_value = {"__sandbox__": "{}"}
        sandbox = manager._repository.load_sandbox("12345")
        lease = MagicMock(lock_name="task-lifecycle:12345", owner_token="owner")
        lease.lost.is_set.return_value = False
        save = mocker.spy(manager._repository, "save_sandbox")
        from executor_manager.models.sandbox import Execution, ExecutionStatus

        pending = Execution.create(
            sandbox.sandbox_id, "work", {"task_id": 12345, "subtask_id": 1}
        )
        mocker.patch.object(
            manager._repository, "list_executions", return_value=([pending], None)
        )
        persist_execution = mocker.spy(manager._repository, "save_execution")

        # Mock ExecutorDispatcher to avoid actual Docker calls
        mock_executor = MagicMock()
        mock_executor.delete_executor.return_value = {"status": "success"}
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )

        await manager._handle_executor_dead(sandbox, lease)

        assert save.call_args.args[0].status is SandboxStatus.FAILED
        assert save.call_args.kwargs["lease_owner"] == ("task-lifecycle:12345", "owner")
        assert (
            persist_execution.call_args.kwargs["expected_status"]
            is ExecutionStatus.PENDING
        )
        assert pending.status is ExecutionStatus.FAILED
        mock_executor.delete_executor.assert_called_once_with(
            sandbox.container_name, can_delete=mocker.ANY
        )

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

    async def test_collect_expired_sandboxes_terminates_old(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox_redis_data,
        mocker,
        sample_sandbox,
    ):
        """Test terminates sandboxes older than 24 hours."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]

        # Mock repository.load_sandbox to return a sandbox
        mocker.patch.object(
            manager._repository, "load_sandbox", return_value=sample_sandbox
        )
        mocker.patch.object(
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
            return_value=(True, "Terminated"),
        )

        await manager._collect_expired_sandboxes()

        mock_terminate.assert_awaited_once_with(
            "12345", mocker.ANY, sample_sandbox, None
        )

    @pytest.mark.asyncio
    async def test_collect_expired_sandboxes_cleans_orphaned(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """An entry without a session hash still deletes its Pod by task id."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        mock_redis_client.hget.return_value = None
        pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
        pipe.hget.return_value = None
        mock_executor = MagicMock()
        mock_executor.delete_executor_by_task_id.return_value = {"status": "success"}
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )

        await manager._collect_expired_sandboxes()

        mock_executor.delete_executor_by_task_id.assert_called_once_with(
            "12345", can_delete=mocker.ANY
        )
        pipe.zrem.assert_called_with("wegent-sandbox:active", "12345")
        pipe.execute.assert_called_once()

    @pytest.mark.asyncio
    async def test_collect_expired_sandboxes_keeps_orphan_when_delete_fails(
        self, sandbox_manager_with_mock_redis, mock_redis_client, mocker
    ):
        """A failed orphan delete keeps the entry so the next GC retries."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        mock_redis_client.hget.return_value = None
        mock_executor = MagicMock()
        mock_executor.delete_executor_by_task_id.return_value = {
            "status": "failed",
            "error_msg": "api unavailable",
        }
        mocker.patch(
            "executor_manager.services.sandbox.manager.ExecutorDispatcher.get_executor",
            return_value=mock_executor,
        )

        await manager._collect_expired_sandboxes()

        mock_executor.delete_executor_by_task_id.assert_called_once_with(
            "12345", can_delete=mocker.ANY
        )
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
            return_value=(True, "Terminated"),
        )

        await manager._collect_expired_sandboxes()

        mock_terminate.assert_not_called()

    @pytest.mark.asyncio
    async def test_collect_expired_sandboxes_deletes_after_archive_grace(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox,
        mocker,
    ):
        """A broken archive must not pin the Pod forever."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        sample_sandbox.last_activity_at = time.time() - 100 * 3600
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
            return_value=(True, "Terminated"),
        )

        await manager._collect_expired_sandboxes()

        mock_terminate.assert_awaited_once_with(
            "12345", mocker.ANY, sample_sandbox, None
        )

    @pytest.mark.asyncio
    async def test_collect_expired_sandboxes_skips_sandbox_renewed_while_archiving(
        self,
        sandbox_manager_with_mock_redis,
        mock_redis_client,
        sample_sandbox,
        mocker,
    ):
        """A task that becomes active during archiving must not be terminated."""
        manager = sandbox_manager_with_mock_redis
        mock_redis_client.zrangebyscore.return_value = ["12345"]
        sample_sandbox.last_activity_at = time.time() - 25 * 3600
        renewed = copy.copy(sample_sandbox)
        renewed.last_activity_at = time.time()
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
            return_value=(True, "Terminated"),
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
            200, json=body, request=httpx.Request("POST", "http://backend")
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
