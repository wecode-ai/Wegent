import asyncio
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock, MagicMock, Mock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

import app.stores.tasks as task_stores
from app.api.endpoints.internal import services
from app.models.kind import Kind
from app.models.project import Project
from app.models.subtask import Subtask, SubtaskStatus
from app.models.task import TaskResource
from app.services import project_service
from app.services.adapters.task_kinds import TaskKindsService
from app.services.adapters.task_kinds.operations import (
    ProjectCleanupUnavailable,
    ProjectTaskQueued,
)
from app.services.execution import inprocess_chat
from app.services.execution.device_socketio import (
    ProjectDeviceClose,
    ProjectDeviceRoutes,
)


def test_internal_standalone_stop_requires_auth_and_acknowledges_exit(monkeypatch):
    monkeypatch.setattr(
        services.settings, "INTERNAL_SERVICE_TOKEN", "test-internal-token"
    )
    monkeypatch.setattr(services.settings, "STANDALONE_MODE", True)
    stop = Mock(side_effect=[False, True])
    monkeypatch.setattr(inprocess_chat, "stop_inprocess_chat", stop)
    app = FastAPI()

    # Exercise the retired handler without registering it in production.
    app.add_api_route(
        "/services/tasks/{task_id}/stop-local-chat",
        services.stop_local_chat,
        methods=["POST"],
        status_code=204,
        dependencies=services.router.dependencies,
    )
    path = "/services/tasks/13/stop-local-chat"
    body = {"timeout": 3}
    headers = {"Authorization": "Bearer test-internal-token"}
    with TestClient(app) as client:
        assert client.post(path, json=body).status_code == 401
        assert (
            client.post(path, json={"timeout": 6}, headers=headers).status_code == 422
        )
        assert client.post(path, json=body, headers=headers).status_code == 409
        assert client.post(path, json=body, headers=headers).status_code == 204
        monkeypatch.setattr(services.settings, "STANDALONE_MODE", False)
        assert client.post(path, json=body, headers=headers).status_code == 404
    assert stop.call_count == 2
    stop.assert_called_with(13, timeout=3)


def _create_mock_task_resource(task_id: int, user_id: int) -> Mock:
    task = Mock(spec=TaskResource)
    task.id = task_id
    task.user_id = user_id
    task.kind = "Task"
    task.is_active = TaskResource.STATE_ACTIVE
    task.updated_at = datetime.now()
    task.json = {
        "kind": "Task",
        "apiVersion": "agent.wecode.io/v1",
        "metadata": {
            "name": f"task-{task_id}",
            "namespace": "default",
            "labels": {"taskType": "chat"},
        },
        "spec": {
            "title": "Test Task",
            "prompt": "Test prompt",
            "teamRef": {"name": "test-team", "namespace": "default"},
            "workspaceRef": {"name": "workspace-1", "namespace": "default"},
        },
        "status": {
            "status": "COMPLETED",
            "progress": 100,
            "createdAt": datetime.now().isoformat(),
            "updatedAt": datetime.now().isoformat(),
        },
    }
    return task


@pytest.mark.parametrize("failure", ["dependency", "budget", "device_lookup"])
def test_project_cleanup_reports_unprocessed_tasks_as_retryable(failure):
    service = TaskKindsService(Kind)
    db = Mock(spec=Session)
    response = Mock()
    response.result.side_effect = TimeoutError

    def dispatch(coroutine, _loop):
        coroutine.close()
        return response

    def clean(*_args, **_kwargs):
        if failure == "device_lookup":
            return service._confirm_project_device_close(
                1, {"device"}, 10, "claim", 5.0, ProjectDeviceRoutes()
            )
        raise ProjectCleanupUnavailable("Shared dependency unavailable")

    with (
        patch("app.core.async_utils.get_main_event_loop", return_value=Mock()),
        patch.object(asyncio, "run_coroutine_threadsafe", side_effect=dispatch),
        patch.object(
            service,
            "_delete_scoped_project_task",
            side_effect=clean,
        ) as cleanup,
        patch(
            "app.services.adapters.task_kinds.operations.monotonic",
            side_effect=[0, 21 if failure == "budget" else 0],
        ),
    ):
        result = service.bulk_delete_project_tasks(
            db, project_id=7, task_ids=[10, 11, 12], user_id=1, client_origin="frontend"
        )
    assert result == ([], ["10", "11", "12"], [], [])
    assert cleanup.call_count == (0 if failure == "budget" else 1)
    assert response.cancel.called is (failure == "device_lookup")


def test_isolated_project_cleanup_gives_middle_tasks_time_between_slow_tasks():
    service = TaskKindsService(Kind)
    db = Mock(spec=Session)
    now = 0.0
    deadlines = []

    def clean(_db, *, task_id, deadline, **_kwargs):
        nonlocal now
        deadlines.append(deadline)
        if task_id in (1, 10):
            now = deadline
            raise ProjectCleanupUnavailable("Task cleanup timed out")
        now += 0.125
        assert now < deadline
        return True

    with (
        patch.object(service, "_delete_scoped_project_task", side_effect=clean),
        patch(
            "app.services.adapters.task_kinds.operations.monotonic",
            side_effect=lambda: now,
        ),
    ):
        result = service.bulk_delete_project_tasks(
            db,
            project_id=7,
            task_ids=list(range(1, 11)),
            user_id=1,
            client_origin="frontend",
            isolate_cleanup_budget=True,
        )

    assert result == ([str(task_id) for task_id in range(2, 10)], ["1", "10"], [], [])
    assert deadlines[0] == 2.0
    assert deadlines[-1] == 20.0
    assert all(deadline <= 20.0 for deadline in deadlines)


@pytest.mark.asyncio
async def test_stop_inprocess_chat_waits_for_execution_exit(monkeypatch):
    from chat_shell.services import chat_service

    started = asyncio.Event()
    released = asyncio.Event()

    async def chat(*args):
        started.set()
        try:
            await asyncio.Future()
        finally:
            released.set()

    monkeypatch.setattr(inprocess_chat, "_is_dispatchable", lambda _task_id: True)
    monkeypatch.setattr(chat_service, "ChatService", lambda: SimpleNamespace(chat=chat))
    request = SimpleNamespace(task_id=13, subtask_id=42, message_id=1)
    run = asyncio.create_task(
        inprocess_chat.dispatch_inprocess_chat(request, Mock(), Mock())
    )
    await asyncio.wait_for(started.wait(), 1)
    assert await asyncio.to_thread(inprocess_chat.stop_inprocess_chat, 13)
    assert released.is_set()
    with pytest.raises(asyncio.CancelledError):
        await run


def test_failed_runtime_cleanup_keeps_project_task_retryable(test_db, test_user):
    from fastapi import HTTPException

    service = TaskKindsService(Kind)
    project = Project(user_id=test_user.id, name="Cleanup", client_origin="frontend")
    test_db.add(project)
    test_db.flush()
    project_id = project.id
    owner_id = test_user.id
    task = TaskResource(
        user_id=owner_id,
        kind="Task",
        name="pending-delete",
        project_id=project_id,
        client_origin="frontend",
        json={"status": {"status": "COMPLETED"}},
    )
    test_db.add(task)
    test_db.commit()
    task_id = task.id

    def cleanup(*_args, **_kwargs):
        assert not test_db.in_transaction()
        with pytest.raises(HTTPException) as exc:
            project_service.delete_project(test_db, project_id, owner_id, "frontend")
        assert exc.value.status_code == 409
        return False

    request = dict(
        project_id=project_id,
        user_id=owner_id,
        client_origin="frontend",
        task_ids=[task_id],
    )
    with patch.object(service, "_cleanup_task_runtime_for_refs", side_effect=cleanup):
        assert service.bulk_delete_project_tasks(test_db, **request) == (
            [],
            [str(task_id)],
            [],
            [],
        )
    assert task.is_active == TaskResource.STATE_PROJECT_DELETING
    assert task.project_id == project_id
    test_db.rollback()

    with (
        patch.object(service, "_cleanup_task_runtime_for_refs", return_value=True),
        patch.object(service, "_cleanup_task_memories"),
    ):
        assert service.bulk_delete_project_tasks(test_db, **request) == (
            [str(task_id)],
            [],
            [],
            [],
        )
    assert task.is_active == TaskResource.STATE_DELETED


@pytest.mark.parametrize(
    "reason",
    [
        "sandbox_metadata_cleared",
        "lifecycle_busy",
        "sandbox_lookup_failed",
        "sandbox_storage_unavailable",
    ],
)
def test_project_delete_completed_chat_shell_task(test_db, test_user, reason):
    service = TaskKindsService(Kind)
    project = Project(user_id=test_user.id, name="Chat", client_origin="frontend")
    test_db.add(project)
    test_db.flush()
    task = TaskResource(
        user_id=test_user.id,
        kind="Task",
        name="completed-chat",
        project_id=project.id,
        client_origin="frontend",
        json={"status": {"status": "COMPLETED"}},
    )
    test_db.add(task)
    test_db.flush()
    message = Subtask(
        task_id=task.id,
        user_id=test_user.id,
        team_id=1,
        title="Chat",
        bot_ids=[],
        status=SubtaskStatus.COMPLETED,
        executor_namespace="standalone",
        executor_name="inprocess-chat",
    )
    test_db.add(message)
    test_db.commit()

    cleared = reason == "sandbox_metadata_cleared"
    sandbox_cleanup = AsyncMock(
        return_value={"reason": reason, "redis_cleared": cleared}
    )
    task_ids = [task.id, task.id + 1]
    with (
        patch(
            "app.services.adapters.task_kinds.operations.settings.STANDALONE_MODE",
            False,
        ),
        patch(
            "app.services.execution.get_executor_runtime_client",
            return_value=SimpleNamespace(cleanup_sandbox_by_task_id=sandbox_cleanup),
        ),
        patch(
            "app.services.adapters.task_kinds.operations.executor_kinds_service"
        ) as executors,
        patch.object(service, "_cleanup_task_memories"),
    ):
        deleted, failed, busy, queued = service.bulk_delete_project_tasks(
            test_db,
            project_id=project.id,
            user_id=test_user.id,
            task_ids=task_ids,
            client_origin="frontend",
        )

    sandbox_cleanup.assert_awaited_once_with(
        task_id=task.id, archive_before_delete=False
    )
    executors.delete_executor_task_async.assert_not_called()
    assert not busy and not queued
    if cleared:
        assert deleted == [str(task.id)] and not failed
        assert task.is_active == TaskResource.STATE_DELETED
        assert message.status == SubtaskStatus.DELETE
        assert message.executor_deleted_at is True
    else:
        assert not deleted
        expected = (
            task_ids
            if reason in {"sandbox_lookup_failed", "sandbox_storage_unavailable"}
            else task_ids[:1]
        )
        assert failed == list(map(str, expected))
        assert task.is_active == TaskResource.STATE_PROJECT_DELETING
        assert message.status == SubtaskStatus.COMPLETED


@pytest.mark.parametrize("legacy_running", [False, True])
def test_project_cleanup_skips_busy_and_queued_tasks_and_keeps_processing(
    test_db, test_user, legacy_running
):
    project = Project(user_id=test_user.id, name="Mixed", client_origin="frontend")
    test_db.add(project)
    test_db.flush()
    tasks = [
        TaskResource(
            user_id=test_user.id,
            kind="Task",
            name=name,
            project_id=project.id,
            client_origin="frontend",
            json={"status": {"status": "COMPLETED"}},
        )
        for name in ("busy", "queued", "ready")
    ]
    if legacy_running:
        tasks[1].json = {
            "status": {"status": "RUNNING"},
            "spec": {"device_id": "legacy"},
        }
    tasks[1].is_active = TaskResource.STATE_ARCHIVED
    test_db.add_all(tasks)
    test_db.commit()
    busy, queued, ready = (task.id for task in tasks)
    project_id, user_id = project.id, test_user.id
    service = TaskKindsService(Kind)
    store = task_stores.task_store
    get_for_update = store.get_by_id_for_update
    clean_runtime = service._cleanup_task_runtime_for_refs

    def lock(db, **kwargs):
        if kwargs["task_id"] == busy:
            assert kwargs["nowait"]
            raise OperationalError(None, None, Exception(3572, "lock unavailable"))
        return get_for_update(db, **kwargs)

    def cleanup(task_id, *args, **kwargs):
        if task_id == queued and legacy_running:
            return clean_runtime(task_id, *args, **kwargs)
        if task_id == queued:
            raise ProjectTaskQueued(can_restore=True)
        return True

    with (
        patch.object(store, "get_by_id_for_update", side_effect=lock),
        patch.object(service, "_cleanup_task_runtime_for_refs", side_effect=cleanup),
        patch.object(
            service,
            "_confirm_project_device_close",
            return_value=ProjectDeviceClose.QUEUED,
        ) as confirm_device,
        patch.object(service, "_cleanup_task_memories"),
    ):
        assert service.bulk_delete_project_tasks(
            test_db,
            project_id=project_id,
            task_ids=[busy, queued, ready],
            user_id=user_id,
            client_origin="frontend",
        ) == ([str(ready)], [], [str(busy)], [str(queued)])

    if legacy_running:
        confirm_device.assert_called_once_with(
            user_id,
            set(),
            queued,
            ANY,
            5.0,
            ANY,
            task_finished=False,
            current_device_id="legacy",
        )

    assert [task.is_active for task in tasks] == [
        TaskResource.STATE_ACTIVE,
        TaskResource.STATE_ARCHIVED,
        TaskResource.STATE_DELETED,
    ]
    assert "_project_deletion_claim" not in tasks[1].json
    assert project.is_active


@pytest.mark.unit
def test_delete_task_terminates_sandbox_runtime_before_soft_delete():
    service = TaskKindsService(Kind)
    db = Mock(spec=Session)
    task = _create_mock_task_resource(100, 1)
    subtask = Mock(spec=Subtask)
    subtask.task_id = 100
    subtask.executor_name = None
    subtask.executor_namespace = None
    subtask.executor_deleted_at = False

    task_query = MagicMock()
    task_query.filter.return_value = task_query
    task_query.first.return_value = task

    subtask_query = MagicMock()
    subtask_query.filter.return_value = subtask_query
    subtask_query.all.return_value = [subtask]
    subtask_query.update.return_value = 1

    def query_side_effect(model):
        if model == TaskResource:
            return task_query
        if model == Subtask:
            return subtask_query
        raise AssertionError(f"Unexpected model query: {model}")

    db.query.side_effect = query_side_effect

    with (
        patch.object(service, "_cleanup_task_memories"),
        patch("app.stores.tasks.sqlalchemy_task_store.flag_modified"),
        patch(
            "app.services.execution.get_executor_runtime_client",
        ) as runtime_client_factory,
    ):
        runtime_client = MagicMock()
        runtime_client.get_sandbox = AsyncMock(
            return_value=({"status": "running", "base_url": "http://sandbox"}, None)
        )
        runtime_client.delete_sandbox = AsyncMock(return_value=(True, None))
        runtime_client_factory.return_value = runtime_client

        service.delete_task(db=db, task_id=100, user_id=1)

    runtime_client.get_sandbox.assert_awaited_once_with("100")
    runtime_client.delete_sandbox.assert_awaited_once_with("100")
    db.commit.assert_called_once()


@pytest.mark.unit
def test_delete_task_falls_back_to_executor_cleanup_when_no_sandbox():
    service = TaskKindsService(Kind)
    db = Mock(spec=Session)
    task = _create_mock_task_resource(101, 1)
    subtask = Mock(spec=Subtask)
    subtask.task_id = 101
    subtask.executor_name = "executor-1"
    subtask.executor_namespace = "wb-plat-ide"
    subtask.executor_deleted_at = False

    task_query = MagicMock()
    task_query.filter.return_value = task_query
    task_query.first.return_value = task

    subtask_query = MagicMock()
    subtask_query.filter.return_value = subtask_query
    subtask_query.all.return_value = [subtask]
    subtask_query.update.return_value = 1

    def query_side_effect(model):
        if model == TaskResource:
            return task_query
        if model == Subtask:
            return subtask_query
        raise AssertionError(f"Unexpected model query: {model}")

    db.query.side_effect = query_side_effect

    with (
        patch.object(service, "_cleanup_task_memories"),
        patch("app.stores.tasks.sqlalchemy_task_store.flag_modified"),
        patch(
            "app.services.execution.get_executor_runtime_client"
        ) as runtime_client_factory,
        patch(
            "app.services.adapters.task_kinds.operations.executor_kinds_service"
        ) as executor_service,
    ):
        runtime_client = MagicMock()
        runtime_client.get_sandbox = AsyncMock(return_value=(None, None))
        runtime_client.delete_sandbox = AsyncMock(return_value=(True, None))
        runtime_client_factory.return_value = runtime_client
        executor_service.delete_executor_task_sync.return_value = {"status": "success"}

        service.delete_task(db=db, task_id=101, user_id=1)

    runtime_client.get_sandbox.assert_awaited_once_with("101")
    runtime_client.delete_sandbox.assert_not_awaited()
    executor_service.delete_executor_task_sync.assert_called_once_with(
        "executor-1",
        "wb-plat-ide",
    )
    db.commit.assert_called_once()


@pytest.mark.unit
def test_delete_task_cleans_runtime_by_task_id_when_executor_binding_missing():
    service = TaskKindsService(Kind)
    db = Mock(spec=Session)
    task = _create_mock_task_resource(102, 1)
    subtask = Mock(spec=Subtask)
    subtask.task_id = 102
    subtask.executor_name = None
    subtask.executor_namespace = None
    subtask.executor_deleted_at = False

    task_query = MagicMock()
    task_query.filter.return_value = task_query
    task_query.first.return_value = task

    subtask_query = MagicMock()
    subtask_query.filter.return_value = subtask_query
    subtask_query.all.return_value = [subtask]
    subtask_query.update.return_value = 1

    def query_side_effect(model):
        if model == TaskResource:
            return task_query
        if model == Subtask:
            return subtask_query
        raise AssertionError(f"Unexpected model query: {model}")

    db.query.side_effect = query_side_effect

    with (
        patch.object(service, "_cleanup_task_memories"),
        patch("app.stores.tasks.sqlalchemy_task_store.flag_modified"),
        patch(
            "app.services.execution.get_executor_runtime_client"
        ) as runtime_client_factory,
        patch(
            "app.services.adapters.task_kinds.operations.executor_kinds_service"
        ) as executor_service,
    ):
        runtime_client = MagicMock()
        runtime_client.get_sandbox = AsyncMock(return_value=(None, None))
        runtime_client.delete_sandbox = AsyncMock(return_value=(True, None))
        runtime_client.cleanup_sandbox_by_task_id = AsyncMock(
            return_value={"deleted": True}
        )
        runtime_client_factory.return_value = runtime_client
        executor_service.delete_executor_task_sync.return_value = {"status": "success"}

        service.delete_task(db=db, task_id=102, user_id=1)

    runtime_client.get_sandbox.assert_awaited_once_with("102")
    runtime_client.delete_sandbox.assert_not_awaited()
    executor_service.delete_executor_task_sync.assert_not_called()
    runtime_client.cleanup_sandbox_by_task_id.assert_awaited_once_with(
        task_id=102,
        archive_before_delete=False,
    )
    db.commit.assert_called_once()


@pytest.mark.parametrize(
    (
        "standalone",
        "refs",
        "manager_expected",
        "cleanup_response",
        "device_accepted",
        "deleted",
    ),
    [
        (False, [], True, {"reason": "executor_manager_error"}, True, False),
        (
            False,
            [],
            True,
            {"reason": "sandbox_metadata_cleared", "redis_cleared": True},
            True,
            True,
        ),
        (True, [], False, {}, True, True),
        (
            True,
            [("standalone", "inprocess-chat"), (None, "device-local")],
            False,
            {},
            True,
            True,
        ),
        (True, [(None, "device-local")], False, {}, False, False),
        (True, [("managed", "executor-1")], True, {}, True, False),
    ],
)
def test_project_delete_requires_confirmed_executor_cleanup(
    standalone, refs, manager_expected, cleanup_response, device_accepted, deleted
):
    service = TaskKindsService(Kind)
    db = Mock(spec=Session)
    task = _create_mock_task_resource(100, 1)
    task.project_id = 7
    task.client_origin = "frontend"
    project_query = Mock()
    project_query.filter.return_value = project_query
    project_query.suffix_with.return_value = project_query
    project_query.first.return_value = (7,)
    db.query.return_value = project_query
    run_cleanup = service._cleanup_task_runtime_for_refs

    def outside_transaction(*args, **kwargs):
        db.commit.assert_called_once()
        assert task.is_active == TaskResource.STATE_PROJECT_DELETING
        return run_cleanup(*args, **kwargs)

    with (
        patch(
            "app.services.adapters.task_kinds.operations.settings.STANDALONE_MODE",
            standalone,
        ),
        patch.object(
            service,
            "_confirm_project_device_close",
            return_value=(
                ProjectDeviceClose.CLOSED
                if device_accepted
                else ProjectDeviceClose.FAILED
            ),
        ) as close_device,
        patch("app.stores.tasks.sqlalchemy_task_store.flag_modified"),
        patch.object(
            service,
            "_cleanup_task_runtime_for_refs",
            side_effect=outside_transaction,
        ),
        patch(
            "app.services.adapters.task_kinds.operations.executor_kinds_service"
            ".delete_executor_task_async",
            side_effect=RuntimeError("Executor unavailable"),
        ),
        patch(
            "app.services.adapters.task_kinds.operations.task_stores"
            ".task_store.get_by_id_for_update",
            return_value=task,
        ),
        patch(
            "app.services.adapters.task_kinds.operations.task_stores"
            ".subtask_store.project_deletion_runtime_refs",
            return_value=(refs, False),
        ),
        patch.object(service, "_cleanup_task_memories"),
        patch.object(service, "_mark_task_deleted") as mark_deleted,
        patch(
            "app.services.execution.get_executor_runtime_client",
        ) as runtime_client_factory,
    ):
        runtime = runtime_client_factory.return_value
        runtime.get_sandbox = AsyncMock(return_value=(None, None))
        runtime.cleanup_sandbox_by_task_id = AsyncMock(return_value=cleanup_response)

        result = service.bulk_delete_project_tasks(
            db,
            project_id=7,
            task_ids=[100],
            user_id=1,
            client_origin="frontend",
        )

    assert result == ((["100"], [], [], []) if deleted else ([], ["100"], [], []))
    assert runtime_client_factory.called is manager_expected
    if any(name == "device-local" for _, name in refs):
        close_device.assert_called_once_with(
            1, {"local"}, 100, ANY, 5.0, ANY, task_finished=True, current_device_id=None
        )
    assert mark_deleted.called is deleted
    assert db.commit.call_count == 2
    assert "_project_deletion_claim" not in task.json
    assert task.is_active == TaskResource.STATE_PROJECT_DELETING


def test_standalone_project_delete_checks_local_run_with_only_historical_device_refs():
    service = TaskKindsService(Kind)
    with (
        patch(
            "app.services.adapters.task_kinds.operations.settings.STANDALONE_MODE", True
        ),
        patch.object(
            service,
            "_confirm_project_device_close",
            return_value=ProjectDeviceClose.CLOSED,
        ),
        patch.object(inprocess_chat, "stop_inprocess_chat", return_value=False) as stop,
    ):
        assert not service._cleanup_task_runtime_for_refs(
            100, 1, [(None, "device-old")], require_complete=True, project_claim="claim"
        )
        stop.assert_called_once_with(100, timeout=5.0)
