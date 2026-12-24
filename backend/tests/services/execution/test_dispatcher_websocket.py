# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for WebSocket dispatch loop handling."""

import asyncio
import threading
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services.execution.device_socketio import (
    ProjectDeviceClose,
    ProjectDeviceRoutes,
    close_project_task_devices,
    publish_device_execution,
)
from app.services.execution.dispatcher import ExecutionDispatcher
from app.services.execution.router import (
    CommunicationMode,
    ExecutionRouter,
    ExecutionTarget,
)
from shared.models import ExecutionRequest
from shared.models.execution import (
    GIT_AUTH_TRANSPORT_DEVICE_LOCAL,
    GIT_AUTH_TRANSPORT_ENCRYPTED_REQUEST_TOKEN,
)


@pytest.mark.parametrize(
    ("features", "task_finished", "reply", "expected"),
    [
        (None, True, None, ProjectDeviceClose.CLOSED),
        (None, False, None, ProjectDeviceClose.QUEUED),
        ({}, True, None, ProjectDeviceClose.CLOSED),
        ({}, False, None, ProjectDeviceClose.QUEUED),
        (
            {"projectTaskClose": True},
            False,
            {"success": True},
            ProjectDeviceClose.FAILED,
        ),
        ({"projectTaskClose": True}, False, TimeoutError(), ProjectDeviceClose.FAILED),
        (
            {"projectTaskClose": True},
            False,
            {"success": False, "closed": False},
            ProjectDeviceClose.FAILED,
        ),
        (
            {"projectTaskClose": True},
            False,
            {"success": True, "closed": True},
            ProjectDeviceClose.FAILED,
        ),
        (
            {"projectTaskClose": True},
            False,
            {"success": True, "closed": True, "queued": True},
            ProjectDeviceClose.FAILED,
        ),
        (
            {"projectTaskClose": True},
            False,
            {"success": True, "closed": False, "queued": True},
            ProjectDeviceClose.FAILED,
        ),
        (
            {"projectTaskClose": True},
            False,
            {"success": True, "closed": True, "queued": False},
            ProjectDeviceClose.CLOSED,
        ),
        (
            {"projectTaskClose": True},
            False,
            {"success": False, "closed": False, "queued": True},
            ProjectDeviceClose.QUEUED,
        ),
    ],
)
async def test_project_device_close_uses_confirmation_only_for_capable_online_devices(
    features, task_finished, reply, expected
):
    with (
        patch(
            "app.services.device_service.device_service.get_device_online_info",
            new_callable=AsyncMock,
            return_value=(
                {"socket_id": "target", "runtime_features": features}
                if features is not None
                else None
            ),
        ) as online,
        patch(
            "app.core.cache.cache_manager.set_or_raise", new_callable=AsyncMock
        ) as fence,
        patch(
            "app.core.cache.cache_manager.delete_unless_json_field_changed",
            new_callable=AsyncMock,
        ) as release_fence,
        patch("app.core.socketio.get_sio") as get_sio,
    ):
        call = get_sio.return_value.call = (
            AsyncMock(side_effect=reply)
            if isinstance(reply, Exception)
            else AsyncMock(return_value=reply)
        )
        assert (
            await close_project_task_devices(
                9,
                {"device"},
                123,
                "token",
                5.0,
                ProjectDeviceRoutes(aliases={}),
                task_finished=task_finished,
            )
            is expected
        )
    online.assert_awaited_once_with(9, "device")
    fence.assert_awaited_once_with(
        "task:delete-fence:123", {"claim": "token"}, expire=900
    )
    if not features:
        call.assert_not_awaited()
        if expected is ProjectDeviceClose.QUEUED:
            release_fence.assert_awaited_once_with(
                "task:delete-fence:123", "claim", "token"
            )
        else:
            release_fence.assert_not_awaited()
        return
    call.assert_awaited_once_with(
        "task:close-session",
        {
            "task_id": "123",
            "require_close_confirmation": True,
            "project_task_close": True,
        },
        to="target",
        namespace="/local-executor",
        timeout=5.0,
    )
    if expected is ProjectDeviceClose.QUEUED:
        release_fence.assert_awaited_once_with(
            "task:delete-fence:123", "claim", "token"
        )
    else:
        release_fence.assert_not_awaited()


async def test_project_device_routes_reuse_lookup_after_waiter_cancellation():
    started = asyncio.Event()
    complete = asyncio.Event()

    async def load(_operation):
        started.set()
        await complete.wait()
        return {}

    routes = ProjectDeviceRoutes()
    with (
        patch(
            "app.services.device_service.device_service.get_device_online_info",
            AsyncMock(return_value=None),
        ),
        patch(
            "app.services.device.plugin_sync_io.run_plugin_sync_db",
            AsyncMock(side_effect=load),
        ) as lookup,
    ):
        first = asyncio.create_task(routes.online(9, "legacy-device"))
        await started.wait()
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        complete.set()
        assert await routes.online(9, "legacy-device") is None
        lookup.assert_awaited_once()


@pytest.mark.parametrize("current_device_id", ["a-capable", "z-legacy"])
async def test_project_device_close_uses_current_device_for_legacy_guard(
    current_device_id,
):
    routes = ProjectDeviceRoutes()
    devices = {
        "a-capable": {
            "socket_id": "capable",
            "runtime_features": {"projectTaskClose": True},
        },
        "z-legacy": {"socket_id": "legacy"},
    }
    with (
        patch.object(
            routes, "online", AsyncMock(side_effect=lambda _, device: devices[device])
        ),
        patch(
            "app.core.cache.cache_manager.set_or_raise", AsyncMock(return_value=True)
        ),
        patch(
            "app.core.cache.cache_manager.delete_unless_json_field_changed",
            AsyncMock(return_value=True),
        ),
        patch(
            "app.services.execution.device_socketio._request_project_task_close",
            AsyncMock(return_value=ProjectDeviceClose.CLOSED),
        ) as close,
    ):
        result = await close_project_task_devices(
            9,
            set(devices),
            123,
            "token",
            5.0,
            routes,
            task_finished=False,
            current_device_id=current_device_id,
        )
    if current_device_id == "z-legacy":
        assert result is ProjectDeviceClose.QUEUED
        close.assert_not_awaited()
    else:
        assert result is ProjectDeviceClose.CLOSED
        close.assert_awaited_once_with("capable", 123, 5.0)


@pytest.mark.parametrize("capable_candidate", [False, True])
async def test_ambiguous_device_alias_defers_unfinished_work_without_closing(
    capable_candidate,
):
    candidates = (
        {
            "first": {
                "socket_id": "online",
                "runtime_features": {"projectTaskClose": True},
            }
        }
        if capable_candidate
        else {}
    )
    with (
        patch(
            "app.services.device_service.device_service.get_device_online_info",
            AsyncMock(return_value=None),
        ),
        patch(
            "app.core.cache.cache_manager.set_or_raise", AsyncMock(return_value=True)
        ),
        patch(
            "app.core.cache.cache_manager.delete_unless_json_field_changed",
            AsyncMock(return_value=True),
        ),
        patch(
            "app.core.cache.cache_manager.mget_or_raise",
            AsyncMock(return_value=candidates),
        ) as lookup,
        patch(
            "app.services.execution.device_socketio._request_project_task_close",
            AsyncMock(),
        ) as close,
    ):
        result = await close_project_task_devices(
            9,
            {"old-alias"},
            123,
            "claim",
            5.0,
            ProjectDeviceRoutes(
                aliases={"old-alias": ("app-record-1", "app-record-2")}
            ),
            task_finished=False,
        )
    assert result is (
        ProjectDeviceClose.FAILED if capable_candidate else ProjectDeviceClose.QUEUED
    )
    lookup.assert_awaited_once()
    close.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("is_group_chat", [False, True])
async def test_dispatch_notifies_task_creation_from_request_metadata(
    is_group_chat: bool,
) -> None:
    dispatcher = ExecutionDispatcher()
    request = ExecutionRequest(
        task_id=1,
        subtask_id=2,
        user={"id": 9},
        bot=[{"shell_type": "Chat"}],
        team_id=5,
        team_name="chat-team",
        task_title="Persisted task title",
        is_group_chat=is_group_chat,
        project_id=8,
    )
    target = ExecutionTarget(mode=CommunicationMode.SSE, url="http://chat-shell")
    ws_emitter = AsyncMock()

    async def start_execution(_request, _target, emitter):
        await emitter.emit_start(task_id=1, subtask_id=2)

    with (
        patch.object(dispatcher, "_recover_executor_if_needed", AsyncMock()),
        patch.object(dispatcher.router, "route", return_value=target),
        patch.object(dispatcher, "_update_subtask_to_running", AsyncMock()),
        patch.object(dispatcher, "_dispatch_sse", side_effect=start_execution),
        patch(
            "app.services.chat.storage.session_manager.set_task_streaming_status",
            AsyncMock(),
        ),
        patch(
            "app.services.chat.webpage_ws_chat_emitter.get_webpage_ws_emitter",
            return_value=ws_emitter,
        ),
    ):
        await dispatcher.dispatch(request)

    ws_emitter.emit_task_created.assert_awaited_once_with(
        user_id=9,
        task_id=1,
        title="Persisted task title",
        team_id=5,
        team_name="chat-team",
        is_group_chat=is_group_chat,
        project_id=8,
    )


@pytest.mark.asyncio
async def test_dispatch_allows_app_device_task_execution() -> None:
    dispatcher = ExecutionDispatcher()
    request = ExecutionRequest(
        task_id=1,
        subtask_id=2,
        message_id=3,
        user={"id": 9, "name": "user9"},
        user_id=9,
        user_name="user9",
        bot=[{"shell_type": "ClaudeCode"}],
    )

    target = ExecutionTarget(
        mode=CommunicationMode.WEBSOCKET,
        namespace="/local-executor",
        event="task:execute",
        room="device:9:app-device",
    )
    with (
        patch.object(dispatcher, "_recover_executor_if_needed", AsyncMock()) as recover,
        patch.object(
            dispatcher,
            "_resolve_device_route_id",
            AsyncMock(return_value="app-device"),
        ),
        patch.object(dispatcher.router, "route", return_value=target),
        patch.object(dispatcher, "_update_subtask_to_running", AsyncMock()),
        patch.object(dispatcher, "_dispatch_websocket", AsyncMock()) as dispatch,
    ):
        await dispatcher.dispatch(
            request,
            device_id="app-device",
            emitter=AsyncMock(),
        )

    recover.assert_awaited_once_with(request, device_id="app-device")
    dispatch.assert_awaited_once()


@pytest.mark.asyncio
async def test_worker_device_dispatch_uses_cross_process_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A worker must not consume its own event in an empty local room."""
    published = []

    class FakeRedis:
        def eval(self, _script, keys, fence, message):
            assert keys == 1
            assert fence == "task:delete-fence:1"
            published.append(("socketio", message))
            return 1

        def close(self):
            return None

    options = {}

    def create_client(*_args, **kwargs):
        options.update(kwargs)
        return FakeRedis()

    monkeypatch.setattr("redis.from_url", create_client)

    await publish_device_execution(
        event="task:execute",
        namespace="/local-executor",
        room="device:9:device-1",
        payload={"task_id": 1},
    )

    channel, raw_message = published[0]
    message = __import__("json").loads(raw_message)
    assert channel == "socketio"
    assert message["method"] == "emit"
    assert message["event"] == "task:execute"
    assert message["namespace"] == "/local-executor"
    assert message["room"] == "device:9:device-1"
    assert message["data"] == [{"task_id": 1}]
    assert message["host_id"]
    assert options["socket_timeout"] == 1.0
    assert options["socket_connect_timeout"] == 1.0


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["slow", "error", "timeout"])
async def test_device_publish_keeps_main_loop_responsive(
    monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    started = threading.Event()
    release = threading.Event()

    class BlockingRedis:
        def eval(self, _script, _keys, _fence, _message):
            started.set()
            release.wait(2)
            if failure == "error":
                raise RuntimeError("Redis unavailable")
            return 1

        def close(self):
            return None

    monkeypatch.setattr("redis.from_url", lambda *_args, **_kwargs: BlockingRedis())
    monkeypatch.setattr(
        "app.services.execution.device_socketio._REDIS_PUBLISH_TIMEOUT_SECONDS",
        0.05,
    )
    publishing = asyncio.create_task(
        publish_device_execution(
            event="task:execute",
            namespace="/",
            room="room",
            payload={},
        )
    )
    try:
        assert await asyncio.to_thread(started.wait, 1)
        assert not publishing.done()
        if failure != "timeout":
            release.set()
        if failure == "slow":
            await publishing
        else:
            with pytest.raises((RuntimeError, TimeoutError)):
                await publishing
    finally:
        release.set()


async def test_app_device_routes_to_record_scoped_socket_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A desktop App alias must target the room joined at registration."""
    from app.models.kind import Kind
    from app.schemas.device import DeviceType

    device = Kind(
        id=58,
        user_id=9,
        kind="Device",
        name="e2e-platform-device-1",
        namespace="default",
        json={"spec": {"deviceType": DeviceType.APP.value}},
    )
    monkeypatch.setattr(
        "app.services.device_service.device_service.get_device_by_device_id",
        lambda _db, **_kwargs: device,
    )
    target_room = await ExecutionDispatcher()._resolve_device_route_id(
        MagicMock(user={"id": 9}), device.name
    )

    assert target_room == "app-record-58"


@pytest.mark.asyncio
async def test_dispatch_websocket_schedules_socket_emit_in_main_loop():
    """WebSocket dispatch should schedule Socket.IO emit in the main loop."""
    dispatcher = ExecutionDispatcher()
    request = MagicMock()
    request.task_id = 1
    request.subtask_id = 2
    request.message_id = 3
    request.user = {"id": 9}
    request.to_dict.return_value = {"task_id": 1}

    target = ExecutionTarget(
        mode=CommunicationMode.WEBSOCKET,
        namespace="/local-executor",
        event="task:execute",
        room="device:9:device-1",
    )
    emitter = AsyncMock()
    sio = MagicMock()

    with (
        patch(
            "app.core.socketio.get_sio",
            return_value=sio,
        ),
        patch.object(
            dispatcher,
            "_set_subtask_executor",
            AsyncMock(),
        ),
        patch(
            "app.services.execution.dispatcher.run_in_main_loop",
            AsyncMock(return_value=None),
        ) as run_in_main_loop_mock,
    ):
        await dispatcher._dispatch_websocket(request, target, emitter)

    emitter.emit_start.assert_awaited_once()
    run_in_main_loop_mock.assert_awaited_once()
    sio.emit.assert_not_called()


@pytest.mark.asyncio
async def test_dispatch_websocket_start_event_includes_current_bot_name():
    """WebSocket dispatch should identify the bot that owns the current subtask."""
    dispatcher = ExecutionDispatcher()
    request = MagicMock()
    request.task_id = 1
    request.subtask_id = 2
    request.message_id = 3
    request.user = {"id": 9}
    request.bot_name = ""
    request.bot = [{"name": "pipeline-bot", "shell_type": "ClaudeCode"}]
    request.to_dict.return_value = {"task_id": 1}

    target = ExecutionTarget(
        mode=CommunicationMode.WEBSOCKET,
        namespace="/local-executor",
        event="task:execute",
        room="device:9:device-1",
    )
    emitter = AsyncMock()

    with (
        patch.object(
            dispatcher,
            "_set_subtask_executor",
            AsyncMock(),
        ),
        patch.object(
            dispatcher,
            "_emit_socketio_in_main_loop",
            AsyncMock(),
        ),
    ):
        await dispatcher._dispatch_websocket(request, target, emitter)

    emitter.emit_start.assert_awaited_once_with(
        task_id=1,
        subtask_id=2,
        message_id=3,
        data={"shell_type": "ClaudeCode", "bot_name": "pipeline-bot"},
    )


@pytest.mark.asyncio
async def test_dispatch_websocket_passes_skill_identity_token_in_payload():
    """WebSocket dispatch should forward skill identity token to device payload."""
    dispatcher = ExecutionDispatcher()
    request = MagicMock()
    request.task_id = 1
    request.subtask_id = 2
    request.message_id = 3
    request.user = {"id": 9}
    request.to_dict.return_value = {
        "task_id": 1,
        "subtask_id": 2,
        "skill_identity_token": "skill-jwt",
    }

    target = ExecutionTarget(
        mode=CommunicationMode.WEBSOCKET,
        namespace="/local-executor",
        event="task:execute",
        room="device:9:device-1",
    )
    emitter = AsyncMock()

    with (
        patch.object(
            dispatcher,
            "_set_subtask_executor",
            AsyncMock(),
        ),
        patch.object(
            dispatcher,
            "_emit_socketio_in_main_loop",
            AsyncMock(),
        ) as emit_mock,
    ):
        await dispatcher._dispatch_websocket(request, target, emitter)

    payload = emit_mock.await_args.args[2]
    assert payload["skill_identity_token"] == "skill-jwt"


@pytest.mark.asyncio
async def test_dispatch_websocket_uses_git_credentials_configured_on_device() -> None:
    dispatcher = ExecutionDispatcher()
    request = ExecutionRequest(
        task_id=1,
        subtask_id=2,
        message_id=3,
        user={
            "id": 9,
            "git_domain": "git.example.com",
            "git_token": "encrypted-token",
        },
        bot=[{"shell_type": "ClaudeCode"}],
        git_auth_transport=GIT_AUTH_TRANSPORT_ENCRYPTED_REQUEST_TOKEN,
    )
    target = ExecutionTarget(
        mode=CommunicationMode.WEBSOCKET,
        namespace="/local-executor",
        event="task:execute",
        room="device:9:device-1",
    )
    emitter = AsyncMock()

    with (
        patch.object(dispatcher, "_set_subtask_executor", AsyncMock()),
        patch.object(
            dispatcher,
            "_emit_socketio_in_main_loop",
            AsyncMock(),
        ) as emit_mock,
    ):
        await dispatcher._dispatch_websocket(request, target, emitter)

    payload = emit_mock.await_args.args[2]
    assert payload["git_auth_transport"] == GIT_AUTH_TRANSPORT_DEVICE_LOCAL
    assert "git_token" not in payload["user"]
    assert request.user["git_token"] == "encrypted-token"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("online", "failing_write", "initial_status", "terminal_status"),
    [
        (False, None, "PENDING", "FAILED"),
        (True, None, "PENDING", "FAILED"),
        (False, "subtask", "PENDING", "FAILED"),
        (False, "task", "PENDING", "FAILED"),
        (False, None, "CANCELLED", "CANCELLED"),
    ],
)
async def test_device_dispatch_failure_persists_terminal_state(
    test_db, online, failing_write, initial_status, terminal_status
):
    from sqlalchemy.exc import OperationalError
    from sqlalchemy.orm import Session

    from app.models.subtask import Subtask, SubtaskStatus
    from app.models.task import TaskResource
    from app.stores.tasks import subtask_store, task_store

    task = TaskResource(
        user_id=9,
        kind="Task",
        name="device-turn",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Task",
            "metadata": {"name": "device-turn", "namespace": "default"},
            "spec": {
                "title": "Device turn",
                "prompt": "Run on device",
                "device_id": "device-1",
                "teamRef": {"name": "device-test-team"},
                "workspaceRef": {"name": "device-test-workspace"},
            },
            "status": {"status": initial_status},
        },
        is_active=TaskResource.STATE_ACTIVE,
    )
    test_db.add(task)
    test_db.flush()
    subtask = Subtask(
        user_id=9,
        task_id=task.id,
        team_id=1,
        title="Device turn",
        bot_ids=[],
        status=SubtaskStatus(initial_status),
    )
    test_db.add(subtask)
    test_db.commit()
    subtask_id = subtask.id
    task_id = task.id
    dispatcher = ExecutionDispatcher()
    request = ExecutionRequest(
        task_id=task.id,
        subtask_id=subtask_id,
        message_id=1,
        user={"id": 9},
        bot=[{"shell_type": "ClaudeCode"}],
    )
    target = ExecutionTarget(
        mode=CommunicationMode.WEBSOCKET,
        namespace="/local-executor",
        event="task:execute",
        room="device:9:device-1",
    )
    delivery = AsyncMock(side_effect=RuntimeError("Redis publish failed"))
    from types import SimpleNamespace

    from app.schemas.device_chat_task import DeviceChatTaskRequest
    from app.services.device_chat_task_service import _run_ai_response

    async def dispatch_turn(**kwargs):
        await dispatcher.dispatch(request, device_id=kwargs["device_id"])

    update = subtask_store.update_fields_if_status
    update_task = task_store.update_json
    connection = test_db.get_bind()

    def session():
        return Session(bind=connection, join_transaction_mode="create_savepoint")

    failed_once = False

    def persist(db, **kwargs):
        nonlocal failed_once
        if failing_write == "subtask" and not failed_once:
            failed_once = True
            raise OperationalError("UPDATE", {}, RuntimeError("connection reset"))
        return update(db, **kwargs)

    def persist_task(db, **kwargs):
        nonlocal failed_once
        if failing_write == "task" and not failed_once:
            failed_once = True
            assert db.get(Subtask, subtask_id).status == SubtaskStatus.FAILED
            raise OperationalError("UPDATE", {}, RuntimeError("connection reset"))
        return update_task(db, **kwargs)

    notifications = AsyncMock()
    with (
        patch.object(subtask_store, "update_fields_if_status", side_effect=persist),
        patch.object(task_store, "update_json", side_effect=persist_task),
        patch(
            "app.services.chat.webpage_ws_chat_emitter.get_webpage_ws_emitter",
            return_value=notifications,
        ),
        patch(
            "app.services.device_chat_task_service.trigger_ai_response_unified",
            side_effect=dispatch_turn,
        ),
        patch("app.services.execution.dispatcher.SessionLocal", side_effect=session),
        patch("app.db.session.SessionLocal", side_effect=session),
        patch(
            "app.services.chat.storage.session_manager.cleanup_streaming_state",
            AsyncMock(),
        ),
        patch.object(dispatcher, "_recover_executor_if_needed", AsyncMock()),
        patch.object(
            dispatcher, "_resolve_device_route_id", AsyncMock(return_value="device-1")
        ),
        patch.object(dispatcher.router, "route", return_value=target),
        patch.object(dispatcher, "_emit_socketio_in_main_loop", delivery),
        patch(
            "app.services.execution.dispatcher.lock_online_device_for_binding",
            return_value="device-1" if online else None,
        ),
        patch(
            "app.services.execution.emitters.status_updating.collect_completed_result",
            AsyncMock(return_value={}),
        ),
    ):
        await _run_ai_response(
            task=task,
            assistant_subtask=subtask,
            team=SimpleNamespace(id=1),
            user=SimpleNamespace(id=9),
            message="Run on device",
            payload=DeviceChatTaskRequest(teamId=1, message="Run on device"),
            device_id="device-1",
            user_subtask_id=0,
            auth_token="",
        )

    test_db.expire_all()
    subtask = test_db.get(Subtask, subtask_id)
    assert subtask is not None
    assert failed_once == (failing_write is not None)
    assert subtask.status == SubtaskStatus(terminal_status)
    assert (
        test_db.get(TaskResource, task_id).json["status"]["status"] == terminal_status
    )
    if terminal_status == "FAILED":
        notifications.emit_chat_error.assert_awaited_once()
        assert notifications.emit_chat_error.await_args.kwargs["task_id"] == task_id
        assert (
            notifications.emit_chat_error.await_args.kwargs["subtask_id"] == subtask_id
        )
        notifications.emit_task_status.assert_awaited_once_with(
            user_id=9, task_id=task_id, status="FAILED"
        )
    else:
        notifications.emit_chat_error.assert_not_awaited()
        notifications.emit_task_status.assert_not_awaited()
    if online:
        delivery.assert_awaited_once()
    else:
        delivery.assert_not_awaited()
        assert subtask.executor_name is None
