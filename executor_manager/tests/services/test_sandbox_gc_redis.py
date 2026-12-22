# SPDX-FileCopyrightText: 2026 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise GC handoff with independent managers, Redis and a loopback archiver."""

import asyncio
import json
import os
import time
from collections.abc import Iterator
from types import SimpleNamespace
from urllib.parse import urlsplit

import httpx
import pytest
import redis
from pytest_httpx import HTTPXMock
from pytest_mock import MockerFixture

from executor_manager.common.config import get_config
from executor_manager.common.distributed_lock import LOCK_KEY_PREFIX, DistributedLock
from executor_manager.executors.docker import executor as docker_executor
from executor_manager.models.sandbox import Sandbox, SandboxStatus
from executor_manager.services.sandbox import manager as sandbox_manager
from executor_manager.services.sandbox.repository import (
    SESSION_HASH_PREFIX,
    SandboxRepository,
)


def _new_manager(client: redis.Redis) -> sandbox_manager.SandboxManager:
    repository = object.__new__(SandboxRepository)
    repository.__init__()
    repository._redis_client = client
    manager = object.__new__(sandbox_manager.SandboxManager)
    manager._repository = repository
    manager._config = get_config()
    manager._lifecycle_lock = DistributedLock(client)
    return manager


@pytest.fixture
def gc_redis_clients(
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[tuple[redis.Redis, redis.Redis]]:
    monkeypatch.setattr(sandbox_manager, "INTERNAL_SERVICE_TOKEN", "archive-test-token")
    url = os.getenv("WEGENT_TEST_SANDBOX_GC_REDIS_URL")
    if not url:
        pytest.skip("requires an isolated loopback Redis fixture")
    assert urlsplit(url).hostname == "127.0.0.1"
    with redis.Redis.from_url(url, decode_responses=True) as first_client:
        with redis.Redis.from_url(url, decode_responses=True) as successor_client:
            yield first_client, successor_client


@pytest.mark.asyncio
async def test_gc_handoff_serializes_archive_on_real_redis(
    gc_redis_clients: tuple[redis.Redis, redis.Redis],
    monkeypatch: pytest.MonkeyPatch,
    mocker: MockerFixture,
) -> None:
    first_client, successor_client = gc_redis_clients
    first = _new_manager(first_client)
    successor = _new_manager(successor_client)
    task_id = "12345"
    task_key = f"{LOCK_KEY_PREFIX}sandbox-gc-task:{task_id}"
    session_key = f"{SESSION_HASH_PREFIX}{task_id}"
    index = first._repository.active_sandboxes_zset
    global_key = f"{LOCK_KEY_PREFIX}sandbox_gc:{index}"
    other = _new_manager(successor_client)
    other._repository._active_sandboxes_zset = f"{index}-other"
    other_index = other._repository.active_sandboxes_zset
    other_terminate = mocker.patch.object(other, "_terminate_expired_sandbox")
    assert not first_client.exists(global_key, task_key, session_key, index)
    monkeypatch.setattr(sandbox_manager, "EXECUTOR_DISPATCHER_MODE", "local")

    sandbox = Sandbox.create("ClaudeCode", 100, "gc-test", metadata={"task_id": 12345})
    sandbox.last_activity_at = time.time() - first._config.timeout.redis_ttl - 1
    assert first._repository.save_sandbox(sandbox)
    first_client.zadd(index, {task_id: sandbox.last_activity_at})
    successor_client.zadd(other_index, {"98765": sandbox.last_activity_at})

    started = asyncio.Event()
    finish = asyncio.Event()
    requests: list[str] = []

    async def archive(
        reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            headers = (await reader.readuntil(b"\r\n\r\n")).decode("ascii")
            length = next(
                int(line.split(":", 1)[1])
                for line in headers.splitlines()
                if line.lower().startswith("content-length:")
            )
            await reader.readexactly(length)
            requests.append(headers.splitlines()[0])
            started.set()
            await finish.wait()
            writer.write(
                b"HTTP/1.1 500 Archive Failed\r\nContent-Length: 0\r\n"
                b"Connection: close\r\n\r\n"
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(archive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    monkeypatch.setattr(sandbox_manager, "TASK_API_DOMAIN", f"http://127.0.0.1:{port}")
    expected_request = (
        f"POST /api/internal/workspace-archives/{task_id}/archive-sandbox HTTP/1.1"
    )

    async with server:
        original = asyncio.create_task(first._collect_expired_sandboxes())
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            task_owner = successor_client.get(task_key)
            assert task_owner
            await asyncio.wait_for(other._collect_expired_sandboxes(), timeout=5)
            other_terminate.assert_awaited_once_with("98765")
            assert successor_client.get(global_key)
            assert successor_client.pexpireat(global_key, 1)
            assert successor_client.get(global_key) is None
            await asyncio.wait_for(successor._collect_expired_sandboxes(), timeout=5)
            assert requests == [expected_request]
            assert successor_client.get(task_key) == task_owner
            finish.set()
            await asyncio.wait_for(original, timeout=5)
            assert successor_client.get(task_key) is None

            await asyncio.wait_for(successor._collect_expired_sandboxes(), timeout=5)
            assert requests == [expected_request, expected_request]
        finally:
            finish.set()
            try:
                await asyncio.wait_for(original, timeout=5)
            finally:
                first_client.delete(session_key)
                first_client.zrem(index, task_id)
                successor_client.zrem(other_index, "98765")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write_failure, has_binding",
    [
        ("binding_revocation", True),
        ("session_deletion", True),
        ("session_deletion", False),
    ],
)
async def test_gc_retries_absent_docker_metadata_cleanup_on_real_redis(
    gc_redis_clients: tuple[redis.Redis, redis.Redis],
    mocker: MockerFixture,
    write_failure: str,
    has_binding: bool,
) -> None:
    client, successor_client = gc_redis_clients
    manager = _new_manager(client)
    successor = _new_manager(successor_client)
    repository = manager._repository
    task_id = "12346"
    sandbox = Sandbox.create("ClaudeCode", 100, "gc-test", metadata={"task_id": 12346})
    sandbox.last_activity_at = time.time() - manager._config.timeout.redis_ttl - 1
    index = repository.active_sandboxes_zset
    container_id = "a" * 64
    session_key = f"{SESSION_HASH_PREFIX}{task_id}"
    binding_key = repository._executor_binding_key(12346, True)
    assert not client.exists(session_key, binding_key, f"{binding_key}:owner")
    assert repository.save_sandbox(sandbox)
    client.zadd(index, {task_id: sandbox.last_activity_at})
    if has_binding:
        assert repository.save_executor_binding(
            12346,
            "submitted-docker-runtime",
            sandbox=True,
            callback_token="b" * 64,
            container_id=container_id,
        )
    mocker.patch.object(sandbox_manager, "EXECUTOR_DISPATCHER_MODE", "docker")
    executor = mocker.patch.object(
        sandbox_manager.ExecutorDispatcher, "get_executor"
    ).return_value
    executor.get_container_status.return_value = {"status": "not_found"}
    executor.inspect_owned_sandbox_running.return_value = None
    executor.task_containers_absent.return_value = True
    archive = mocker.patch.object(
        sandbox_manager.SandboxManager,
        "_archive_sandbox_before_cleanup",
        return_value=sandbox_manager._SandboxArchiveOutcome.FAILED,
    )
    failed_write = (
        "revoke_executor_binding"
        if write_failure == "binding_revocation"
        else "delete_sandbox_if_current"
    )
    mocker.patch.object(repository, failed_write, return_value=False)
    try:
        await manager._terminate_expired_sandbox(task_id)
        intermediate = successor._repository.load_sandbox(task_id)
        assert intermediate is not None
        assert intermediate.status is SandboxStatus.TERMINATING
        assert intermediate.cleanup_container_removed
        binding = successor._repository.load_executor_binding_full(12346, sandbox=True)
        assert (binding is None) == (write_failure == "session_deletion")

        await successor._terminate_expired_sandbox(task_id)
        assert successor._repository.load_sandbox(task_id) is None
        assert (
            successor._repository.load_executor_binding_full(12346, sandbox=True)
            is None
        )
        assert successor_client.zscore(index, task_id) is None
        assert successor_client.get(f"{binding_key}:owner") is None
        archive.assert_not_awaited()
        if has_binding:
            executor.get_container_status.assert_called_once_with(
                container_id, timeout=10
            )
            executor.task_containers_absent.assert_not_called()
        else:
            executor.get_container_status.assert_not_called()
            executor.task_containers_absent.assert_called_once_with(task_id)
        executor.delete_executor.assert_not_called()
        executor.delete_executor_by_task_id.assert_not_called()
    finally:
        client.delete(session_key, binding_key, f"{binding_key}:owner")
        client.zrem(index, task_id)


@pytest.mark.parametrize(
    "case",
    [
        "running",
        "wrong_owner",
        "binding_replaced",
        "delete_retry",
        "binding_lost_absent",
        "binding_lost_running",
        "stopped_disabled",
        "stopped_within_grace",
        "stopped_archive_failed",
        "stopped_binding_replaced",
        "stopped_wrong_owner",
    ],
)
async def test_gc_archives_the_verified_runtime_after_interrupted_startup(
    gc_redis_clients: tuple[redis.Redis, redis.Redis],
    mocker: MockerFixture,
    httpx_mock: HTTPXMock,
    case: str,
) -> None:
    client, _ = gc_redis_clients
    manager = _new_manager(client)
    repository = manager._repository
    task_id = 12348
    real_name = "submitted-docker-runtime"
    container_id = "a" * 64
    session_key = f"{SESSION_HASH_PREFIX}{task_id}"
    index = repository.active_sandboxes_zset
    binding_key = repository._executor_binding_key(task_id, True)
    sandbox = Sandbox.create(
        "ClaudeCode", 100, "gc-test", metadata={"task_id": task_id}
    )
    stopped = case.startswith("stopped_")
    beyond_grace = stopped and case != "stopped_within_grace"
    sandbox.last_activity_at = (
        time.time() - (4 if beyond_grace else 1) * manager._config.timeout.redis_ttl - 1
    )
    assert repository.save_sandbox(sandbox)
    client.zadd(index, {str(task_id): sandbox.last_activity_at})
    assert repository.save_executor_binding(
        task_id,
        real_name,
        sandbox=True,
        callback_token="b" * 64,
        container_id=container_id,
    )

    mocker.patch.object(sandbox_manager, "EXECUTOR_DISPATCHER_MODE", "docker")
    mocker.patch.object(sandbox_manager, "TASK_API_DOMAIN", "http://archive.test")
    executor = object.__new__(docker_executor.DockerExecutor)
    wrong_owner = case in {"wrong_owner", "stopped_wrong_owner"}
    owner = "other-owner" if wrong_owner else docker_executor.CONTAINER_OWNER
    running = "false" if stopped else "true"
    executor.subprocess = SimpleNamespace(
        run=mocker.Mock(
            return_value=SimpleNamespace(
                returncode=0,
                stdout=f"{container_id} /{real_name} {running} {owner} {task_id} sandbox",
            )
        )
    )
    mocker.patch.object(
        sandbox_manager.ExecutorDispatcher, "get_executor", return_value=executor
    )
    status_probe = mocker.patch.object(
        executor,
        "get_container_status",
        return_value={"status": "exited" if stopped else "running"},
    )
    retry = case == "delete_retry" or case.startswith("binding_lost")
    delete = mocker.patch.object(
        docker_executor,
        "delete_container",
        side_effect=(
            [{"status": "failed"}, {"status": "success"}]
            if retry
            else [{"status": "success"}]
        ),
    )

    if case == "stopped_disabled":

        def delete_without_archive(archived_id: str) -> dict[str, str]:
            assert archived_id == container_id
            checkpoint = repository.load_sandbox(str(task_id))
            assert checkpoint is not None and checkpoint.cleanup_archive is None
            return {"status": "success"}

        delete.side_effect = delete_without_archive

    def archive(_request: httpx.Request) -> httpx.Response:
        delete.assert_not_called()
        if case == "stopped_archive_failed":
            return httpx.Response(500, json={"detail": "Failed to archive sandbox"})
        if case in {"binding_replaced", "stopped_binding_replaced"}:
            assert repository.save_executor_binding(
                task_id,
                real_name,
                sandbox=True,
                callback_token="c" * 64,
                container_id="d" * 64,
            )
        if stopped:
            return httpx.Response(409, json={"detail": "workspace_archive_disabled"})
        return httpx.Response(
            200, json={"success": True, "archive": {"storageKey": "backup"}}
        )

    if not wrong_owner:
        httpx_mock.add_callback(
            archive,
            method="POST",
            url=f"http://archive.test/api/internal/workspace-archives/{task_id}/archive-sandbox",
        )
    try:
        await manager._terminate_expired_sandbox(str(task_id))
        if wrong_owner or case in {
            "binding_replaced",
            "stopped_binding_replaced",
            "stopped_within_grace",
            "stopped_archive_failed",
        }:
            delete.assert_not_called()
            retained = repository.load_sandbox(str(task_id))
            assert (
                retained is not None
                and retained.container_name == sandbox.container_name
            )
        else:
            if retry:
                retained = repository.load_sandbox(str(task_id))
                assert retained is not None and retained.container_name == real_name
                assert retained.status is SandboxStatus.TERMINATING
                if case.startswith("binding_lost"):
                    client.delete(binding_key, f"{binding_key}:owner")
                    if case == "binding_lost_absent":
                        status_probe.return_value = {"status": "not_found"}
                await manager._terminate_expired_sandbox(str(task_id))
            assert delete.call_args_list == [mocker.call(container_id)] * (
                2 if case == "delete_retry" else 1
            )
            kept = case == "binding_lost_running"
            assert (repository.load_sandbox(str(task_id)) is not None) == kept
            assert (client.zscore(index, str(task_id)) is not None) == kept
            if case.startswith("binding_lost"):
                status_probe.assert_called_once_with(container_id, timeout=10)
        requests = httpx_mock.get_requests()
        assert len(requests) == (0 if wrong_owner else 1)
        if not wrong_owner:
            request = requests[0]
            assert request.headers["Authorization"] == "Bearer archive-test-token"
            assert json.loads(request.content)["executor_name"] == container_id
        for call in executor.subprocess.run.call_args_list:
            assert call.args[0][-1] == container_id
    finally:
        client.delete(session_key, binding_key, f"{binding_key}:owner")
        client.zrem(index, str(task_id))


@pytest.mark.parametrize("has_session", [False, True])
@pytest.mark.parametrize(
    "inventory", ["stopped", "unclassified", "unavailable", "absent"]
)
async def test_gc_preserves_unbound_docker_workspace(
    gc_redis_clients: tuple[redis.Redis, redis.Redis],
    mocker: MockerFixture,
    has_session: bool,
    inventory: str,
) -> None:
    client, _ = gc_redis_clients
    manager = _new_manager(client)
    repository = manager._repository
    task_id = "12347"
    index = repository.active_sandboxes_zset
    session_key = f"{SESSION_HASH_PREFIX}{task_id}"
    idle_at = time.time() - 4 * manager._config.timeout.redis_ttl
    if has_session:
        sandbox = Sandbox.create(
            "ClaudeCode", 100, "gc-test", metadata={"task_id": int(task_id)}
        )
        sandbox.last_activity_at = idle_at
        assert repository.save_sandbox(sandbox)
    client.zadd(index, {task_id: idle_at})

    mocker.patch.object(sandbox_manager, "EXECUTOR_DISPATCHER_MODE", "docker")
    mocker.patch.object(
        sandbox_manager.ExecutorDispatcher,
        "get_executor",
        return_value=object.__new__(docker_executor.DockerExecutor),
    )
    lookup = mocker.patch.object(
        docker_executor,
        "get_running_task_details",
        return_value={
            "status": "failed" if inventory == "unavailable" else "success",
            "containers": (
                [
                    {
                        "task_type": "sandbox",
                        "container_id": "c" * 64,
                        "container_name": "stopped-sandbox",
                    }
                ]
                if inventory == "stopped"
                else (
                    [{"task_type": "online", "container_id": "d" * 64}]
                    if inventory == "unclassified"
                    else []
                )
            ),
        },
    )
    delete = mocker.patch.object(docker_executor, "delete_container")
    delete_by_name = mocker.patch.object(
        docker_executor.DockerExecutor, "delete_executor"
    )
    mocker.patch.object(
        manager,
        "_archive_sandbox_before_cleanup",
        return_value=sandbox_manager._SandboxArchiveOutcome.FAILED,
    )
    try:
        await manager._terminate_expired_sandbox(task_id)
        lookup.assert_called_once_with(
            label_selector=f"task_id={task_id}", include_stopped=True
        )
        delete.assert_not_called()
        delete_by_name.assert_not_called()
        retained = inventory != "absent"
        assert (client.zscore(index, task_id) is not None) == retained
        assert (repository.load_sandbox(task_id) is not None) == (
            retained and has_session
        )
    finally:
        client.delete(session_key)
        client.zrem(index, task_id)
