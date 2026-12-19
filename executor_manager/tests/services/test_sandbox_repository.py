# SPDX-FileCopyrightText: 2025 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for deployment-scoped sandbox persistence."""

import json
from unittest.mock import AsyncMock

import pytest
import redis

from executor_manager.common.config import reset_config
from executor_manager.common.singleton import SingletonMeta
from executor_manager.services.sandbox.repository import (
    LEGACY_ACTIVE_SANDBOXES_ZSET,
    ExecutionStorageUnavailable,
    SandboxRepository,
    _build_active_sandboxes_zset,
)


@pytest.fixture(autouse=True)
def reset_repository_state(monkeypatch):
    """Reset singleton and environment-derived configuration for each test."""
    for env_name in (
        "SANDBOX_MANAGER_SCOPE",
        "EXECUTOR_MANAGER_HEARTBEAT_BASE_URL",
        "EXECUTOR_MANAGER_URL",
        "EXECUTOR_MANAGER_CALLBACK_URL",
        "SERVICE_POOL",
    ):
        monkeypatch.delenv(env_name, raising=False)
    reset_config()
    SingletonMeta.reset_all_instances()
    yield
    reset_config()
    SingletonMeta.reset_all_instances()


def _create_repository(mocker, mock_redis_client) -> SandboxRepository:
    mocker.patch(
        "executor_manager.services.sandbox.repository."
        "RedisClientFactory.get_sync_client",
        return_value=mock_redis_client,
    )
    return SandboxRepository()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("executor_name", "sandbox_token"),
    [("sandbox-42", "sandbox-token"), ("replacement-42", None)],
)
async def test_callback_auth_reads_only_live_matching_leases(
    mocker, mock_redis_client, executor_name, sandbox_token
):
    repository = _create_repository(mocker, mock_redis_client)
    client = mocker.Mock()
    client.mget = AsyncMock(
        return_value=[
            json.dumps({"callback_token": "revoked-token", "revoked": True}),
            json.dumps(
                {"executor_name": "sandbox-42", "callback_token": "sandbox-token"}
            ),
        ]
    )
    mocker.patch.object(repository, "_get_async_client", return_value=client)

    assert await repository.load_callback_auth_tokens(42, executor_name) == (
        None,
        sandbox_token,
    )
    client.mget.assert_awaited_once_with(["task_executor:42", "sandbox_executor:42"])


@pytest.mark.parametrize("ttl", ["0", "-1"])
def test_repository_rejects_non_positive_binding_ttl(
    monkeypatch, mocker, mock_redis_client, ttl
):
    monkeypatch.setenv("SANDBOX_EXECUTOR_BINDING_TTL", ttl)

    with pytest.raises(
        ValueError, match="SANDBOX_EXECUTOR_BINDING_TTL must be positive"
    ):
        _create_repository(mocker, mock_redis_client)


def test_restore_retry_binding_rejects_a_replaced_runtime(mocker, mock_redis_client):
    repository = _create_repository(mocker, mock_redis_client)
    pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
    pipe.hget.return_value = json.dumps(
        {"container_name": "new-runtime", "status": "pending"}
    )
    binding = {
        "sandbox": True,
        "callback_token": "test-token",
        "container_id": "docker-id",
        "require_pending_sandbox": True,
    }

    assert not repository.save_executor_binding(123, "old-runtime", **binding)
    pipe.setex.assert_not_called()
    assert repository.save_executor_binding(123, "new-runtime", **binding)
    pipe.setex.assert_called_once()
    pipe.execute.assert_called_once()


def test_manager_scope_prefers_explicit_configuration(
    monkeypatch, mocker, mock_redis_client
):
    """An explicit manager scope must override URL-derived defaults."""
    monkeypatch.setenv("SANDBOX_MANAGER_SCOPE", "simulation-manager")
    monkeypatch.setenv(
        "EXECUTOR_MANAGER_HEARTBEAT_BASE_URL", "http://production-manager"
    )

    repository = _create_repository(mocker, mock_redis_client)

    assert repository.active_sandboxes_zset == _build_active_sandboxes_zset(
        "simulation-manager"
    )


def test_delete_sandbox_preserves_retry_state_when_session_lookup_fails(
    mocker, mock_redis_client
):
    repository = _create_repository(mocker, mock_redis_client)
    mock_redis_client.hget.side_effect = OSError("Redis temporarily unavailable")

    assert repository.delete_sandbox("12345") is False

    mock_redis_client.zrem.assert_not_called()
    mock_redis_client.delete.assert_not_called()


def test_delete_sandbox_keeps_lookup_indexes_when_session_removal_fails(
    mocker, mock_redis_client
):
    repository = _create_repository(mocker, mock_redis_client)
    mock_redis_client.hget.return_value = (
        '{"container_name":"executor","metadata":{"e2b_sandbox_id":"sandbox-e2b"}}'
    )
    mock_redis_client.delete.side_effect = OSError("Redis temporarily unavailable")
    delete_e2b_index = mocker.spy(repository, "_delete_e2b_index")

    assert repository.delete_sandbox("12345") is False
    delete_e2b_index.assert_not_called()
    mock_redis_client.zrem.assert_not_called()

    mock_redis_client.delete.side_effect = None
    assert repository.delete_sandbox("12345") is True
    delete_e2b_index.assert_called_once_with("sandbox-e2b")
    mock_redis_client.zrem.assert_called()


def test_manager_scope_uses_stable_heartbeat_url(
    monkeypatch, mocker, mock_redis_client
):
    """Replicas with the same callback URL must share one active index."""
    heartbeat_url = "http://simulation-executor-manager/executor-manager"
    monkeypatch.setenv("EXECUTOR_MANAGER_HEARTBEAT_BASE_URL", heartbeat_url)

    repository = _create_repository(mocker, mock_redis_client)

    assert repository.active_sandboxes_zset == _build_active_sandboxes_zset(
        heartbeat_url
    )
    assert repository.active_sandboxes_zset != LEGACY_ACTIVE_SANDBOXES_ZSET


def test_save_sandbox_migrates_legacy_active_membership(
    monkeypatch, mocker, mock_redis_client, sample_sandbox
):
    """Saving must hide the sandbox from old managers scanning the global index."""
    monkeypatch.setenv("SANDBOX_MANAGER_SCOPE", "simulation-manager")
    repository = _create_repository(mocker, mock_redis_client)

    assert repository.save_sandbox(sample_sandbox) is True

    mock_redis_client.zrem.assert_called_with(LEGACY_ACTIVE_SANDBOXES_ZSET, "12345")
    mock_redis_client.zadd.assert_called_once()
    assert mock_redis_client.zadd.call_args.args[0] == repository.active_sandboxes_zset


@pytest.mark.parametrize("replace_after_read", [False, True])
def test_conditional_delete_preserves_a_replacement(
    mocker, mock_redis_client, sample_sandbox, replace_after_read
):
    repository = _create_repository(mocker, mock_redis_client)
    pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
    pipe.get.return_value = "owner"
    pipe.hget.return_value = json.dumps(
        {
            "created_at": sample_sandbox.created_at + (0 if replace_after_read else 1),
            "container_name": sample_sandbox.container_name,
            "last_activity_at": sample_sandbox.last_activity_at,
            "status": "terminating",
        }
    )
    if replace_after_read:
        pipe.execute.side_effect = redis.WatchError

    assert not repository.delete_sandbox_if_current(
        "12345",
        sample_sandbox,
        lease_owner=("task-lifecycle:12345", "owner"),
        require_definitive_result=True,
    )
    pipe.watch.assert_called_once_with(
        "wegent-sandbox:lock:task-lifecycle:12345", "wegent-sandbox-session:12345"
    )
    if replace_after_read:
        pipe.execute.assert_called_once()
    else:
        pipe.delete.assert_not_called()
        pipe.zrem.assert_not_called()


def test_conditional_delete_reports_disconnected_watch(mocker, mock_redis_client):
    repository = _create_repository(mocker, mock_redis_client)
    pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
    pipe.get.return_value = "owner"
    pipe.hget.return_value = None
    disconnected = redis.WatchError("Connection lost while watching")
    disconnected.__cause__ = redis.ConnectionError()
    pipe.execute.side_effect = disconnected

    with pytest.raises(ExecutionStorageUnavailable):
        repository.delete_sandbox_if_current(
            "12345",
            None,
            lease_owner=("task-lifecycle:12345", "owner"),
            require_definitive_result=True,
        )


def test_conditional_cleanup_keeps_pending_restore_until_recreation(
    monkeypatch, mocker, mock_redis_client, sample_sandbox
):
    monkeypatch.setenv("WORKSPACE_ARCHIVE_RETENTION_DAYS", "45")
    repository = _create_repository(mocker, mock_redis_client)
    sample_sandbox.set_terminating()
    sample_sandbox.metadata.update(
        {"workspace_restore_pending": True, "auth_token": "example"}
    )
    pipe = mock_redis_client.pipeline.return_value.__enter__.return_value
    pipe.get.return_value = "owner"
    pipe.hget.return_value = json.dumps(
        {
            "created_at": sample_sandbox.created_at,
            "container_name": sample_sandbox.container_name,
            "last_activity_at": sample_sandbox.last_activity_at,
            "shell_type": sample_sandbox.shell_type,
            "user_id": sample_sandbox.user_id,
            "user_name": sample_sandbox.user_name,
            "status": sample_sandbox.status.value,
            "metadata": sample_sandbox.metadata,
        }
    )

    assert repository.delete_sandbox_if_current(
        "12345", sample_sandbox, lease_owner=("task-lifecycle:12345", "owner")
    )

    key, field, saved = pipe.hset.call_args.args
    mock_redis_client.hget.return_value = saved
    retained = repository.load_sandbox("12345", require_definitive_result=True)
    assert retained.status.value == "terminated"
    assert retained.cleanup_container_removed and retained.base_url is None
    assert retained.metadata == {"task_id": 12345, "workspace_restore_pending": True}
    assert field == "__sandbox__"
    pipe.expire.assert_called_once_with(key, 45 * 86400)
    pipe.zrem.assert_any_call(repository.active_sandboxes_zset, "12345")

    interrupted = json.loads(saved)
    interrupted["status"] = "terminating"
    mock_redis_client.hgetall.return_value = {field: json.dumps(interrupted)}
    assert repository.list_executions("12345") == ([], "Sandbox 12345 not found")


def test_get_active_sandbox_ids_reads_only_owned_index(
    monkeypatch, mocker, mock_redis_client
):
    """Lifecycle scans must not enumerate sandboxes owned by another deployment."""
    monkeypatch.setenv("SANDBOX_MANAGER_SCOPE", "simulation-manager")
    mock_redis_client.zrange.return_value = ["12345"]
    repository = _create_repository(mocker, mock_redis_client)

    assert repository.get_active_sandbox_ids() == ["12345"]

    mock_redis_client.zrange.assert_called_once_with(
        repository.active_sandboxes_zset, 0, -1
    )


@pytest.mark.asyncio
async def test_get_active_sandbox_ids_async_reads_only_owned_index(
    monkeypatch, mocker, mock_redis_client
):
    """Async heartbeat scans must use the same deployment-scoped index."""
    monkeypatch.setenv("SANDBOX_MANAGER_SCOPE", "simulation-manager")
    repository = _create_repository(mocker, mock_redis_client)
    async_client = mocker.MagicMock()
    async_client.zrange = AsyncMock(return_value=["12345"])
    repository._async_redis_client = async_client

    assert await repository.get_active_sandbox_ids_async() == ["12345"]

    async_client.zrange.assert_awaited_once_with(
        repository.active_sandboxes_zset, 0, -1
    )
