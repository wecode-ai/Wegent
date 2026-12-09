# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from executor_manager.executors.docker.executor import DockerExecutor
from executor_manager.routers import routers


@pytest.fixture
def repository(mocker):
    repo = mocker.patch(
        "executor_manager.services.sandbox.repository.get_sandbox_repository"
    ).return_value
    mocker.patch.object(routers, "ExecutorCleanupRepository", return_value=repo)
    repo.get_pending_executor_cleanup.return_value = None
    repo.begin_executor_cleanup.side_effect = lambda name, namespace, target: target
    return repo


class NamespaceAwareDeleteExecutor:
    def get_executor_task_id(self, executor_name):
        return None

    def delete_executor(self, executor_name, executor_namespace=None):
        return {
            "status": "success",
            "executor_name": executor_name,
            "executor_namespace": executor_namespace,
        }


class LegacyDeleteExecutor:
    def get_executor_task_id(self, executor_name):
        return None

    def delete_executor(self, executor_name):
        return {"status": "success", "executor_name": executor_name}


class WarmPoolDeleteExecutor:
    def get_executor_task_id(self, executor_name):
        return "123"

    def delete_executor(self, executor_name, executor_namespace=None):
        return {"status": "success", "executor_name": executor_name}


class DockerDeleteExecutor(WarmPoolDeleteExecutor):
    def delete_executor(self, executor_name, executor_namespace=None):
        return {
            **super().delete_executor(executor_name, executor_namespace),
            "container_id": "a" * 64,
        }


@pytest.mark.asyncio
async def test_delete_executor_forwards_executor_namespace(mocker, repository):
    http_request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))
    mocker.patch.object(
        routers.ExecutorDispatcher,
        "get_executor",
        return_value=NamespaceAwareDeleteExecutor(),
    )

    result = await routers.delete_executor(
        request=routers.DeleteExecutorRequest(
            executor_name="executor-1",
            executor_namespace="test-executor-namespace",
        ),
        http_request=http_request,
    )

    assert result == {
        "status": "success",
        "executor_name": "executor-1",
        "executor_namespace": "test-executor-namespace",
    }


@pytest.mark.asyncio
async def test_delete_executor_supports_legacy_executor_signature(mocker, repository):
    http_request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))
    mocker.patch.object(
        routers.ExecutorDispatcher,
        "get_executor",
        return_value=LegacyDeleteExecutor(),
    )

    result = await routers.delete_executor(
        request=routers.DeleteExecutorRequest(
            executor_name="executor-1",
            executor_namespace="test-executor-namespace",
        ),
        http_request=http_request,
    )

    assert result == {"status": "success", "executor_name": "executor-1"}


@pytest.mark.asyncio
async def test_delete_executor_does_not_repeat_a_failed_runtime_delete(
    mocker, repository
):
    executor = NamespaceAwareDeleteExecutor()
    delete = mocker.patch.object(
        executor, "delete_executor", side_effect=TypeError("cleanup response invalid")
    )
    mocker.patch.object(
        routers.ExecutorDispatcher, "get_executor", return_value=executor
    )
    request = routers.DeleteExecutorRequest(
        executor_name="executor-1", executor_namespace="test-executor-namespace"
    )
    http_request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))

    with pytest.raises(HTTPException) as failure:
        await routers.delete_executor(request, http_request)

    assert failure.value.status_code == 500
    delete.assert_called_once_with(
        "executor-1", executor_namespace="test-executor-namespace"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("binding_revoked", [True, False])
@pytest.mark.parametrize(
    "executor_type", [WarmPoolDeleteExecutor, DockerDeleteExecutor]
)
async def test_delete_executor_clears_only_its_management_state(
    mocker, repository, binding_revoked, executor_type
):
    http_request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))
    mocker.patch.object(
        routers.ExecutorDispatcher,
        "get_executor",
        return_value=executor_type(),
    )
    heartbeat_manager = mocker.MagicMock()
    heartbeat_manager.delete_heartbeat = mocker.AsyncMock()
    mocker.patch(
        "executor_manager.services.heartbeat_manager.get_heartbeat_manager",
        return_value=heartbeat_manager,
    )
    tracker = mocker.MagicMock()
    mocker.patch(
        "executor_manager.services.task_heartbeat_manager.get_running_task_tracker",
        return_value=tracker,
    )
    repository.revoke_executor_binding.return_value = binding_revoked

    result = await routers.delete_executor(
        request=routers.DeleteExecutorRequest(executor_name="executor-claim-1"),
        http_request=http_request,
    )

    assert result["status"] == "success"
    assert result["executor_name"] == "executor-claim-1"
    repository.revoke_executor_binding.assert_called_once_with(
        123,
        expected_executor_name="executor-claim-1",
        expected_container_id="a" * 64 if executor_type is DockerDeleteExecutor else "",
        sandbox=False,
    )
    if binding_revoked:
        heartbeat_manager.delete_heartbeat.assert_awaited_once()
        tracker.remove_running_task.assert_called_once_with(123)
    else:
        heartbeat_manager.delete_heartbeat.assert_not_awaited()
        tracker.remove_running_task.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox", [False, True])
async def test_delete_executor_resumes_cleanup_after_revocation_failure(
    mocker, repository, sandbox
):
    executor = mocker.Mock(spec=DockerExecutor)
    target = (123, "a" * 64, sandbox)
    executor.get_executor_cleanup_target.return_value = target
    executor.delete_executor.side_effect = [
        {"status": "success", "container_id": target[1]},
        {"status": "not_found", "container_id": target[1]},
    ]
    mocker.patch.object(
        routers.ExecutorDispatcher, "get_executor", return_value=executor
    )
    repository.get_pending_executor_cleanup.side_effect = [None, target]
    repository.revoke_executor_binding.side_effect = [None, True]
    clear_tracking = mocker.patch.object(routers, "_clear_deleted_executor_tracking")
    request = routers.DeleteExecutorRequest(executor_name="executor-1")
    http_request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))

    with pytest.raises(HTTPException) as error:
        await routers.delete_executor(request, http_request)
    assert error.value.status_code == 503
    repository.finish_executor_cleanup.assert_not_called()
    clear_tracking.assert_not_awaited()

    assert (await routers.delete_executor(request, http_request))["status"] == "success"
    executor.get_executor_cleanup_target.assert_called_once_with("executor-1")
    assert executor.delete_executor.call_args_list == [
        mocker.call("executor-1", expected_container_id=target[1]),
        mocker.call("executor-1", expected_container_id=target[1]),
    ]
    repository.finish_executor_cleanup.assert_called_once_with("executor-1", "", target)
    revoke_call = mocker.call(
        123,
        expected_executor_name="executor-1",
        expected_container_id=target[1],
        sandbox=sandbox,
    )
    assert repository.revoke_executor_binding.call_args_list == [
        revoke_call,
        revoke_call,
    ]
    clear_tracking.assert_awaited_once_with(123, sandbox)
