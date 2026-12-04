# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for the Wework runtime IPC relay namespace."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.api.ws import device_namespace, local_task_responses, wework_runtime_namespace
from app.api.ws.device_namespace import DeviceNamespace
from app.api.ws.wework_runtime_namespace import WeworkRuntimeNamespace
from app.core.socketio import SOCKETIO_MAX_HTTP_BUFFER_SIZE


@pytest.fixture(autouse=True)
def runtime_notification_sender(monkeypatch):
    """Keep namespace tests isolated from notification DB and provider I/O."""

    sender = AsyncMock(return_value={"sent": 0, "results": []})
    monkeypatch.setattr(
        "app.services.wework_api.events.publish_runtime_event", AsyncMock()
    )
    monkeypatch.setattr(
        device_namespace.im_notification_dispatcher,
        "send_runtime_task_update_for_user",
        sender,
    )
    return sender


def _im_source() -> dict:
    return {
        "source": "im",
        "channel_type": "dingtalk",
        "external_id": "dingtalk:conversation-1:user-1",
    }


async def _relay_runtime_event(namespace, monkeypatch, payload: dict) -> dict:
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "local-device"}),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(device_namespace, "get_sio", lambda: AsyncMock())
    return await namespace.on_runtime_event(
        "device-sid",
        {"type": "event", "event": payload["event_type"], "payload": payload},
    )


@pytest.mark.asyncio
async def test_runtime_event_forwards_im_chunk_to_channel_callbacks(monkeypatch):
    """IM-originated native runtime output must reach the channel emitter.

    The native runtime relays its stream only as ``runtime:event`` envelopes,
    so the relay path itself has to feed the IM callbacks; otherwise the
    DingTalk AI card stays on its placeholder forever.
    """

    namespace = DeviceNamespace()
    forward = AsyncMock()
    monkeypatch.setattr(
        local_task_responses, "forward_event_to_channel_callbacks", forward
    )

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": "response.output_text.delta",
            "taskId": "runtime-375023196",
            "subtaskId": "runtime-375023196",
            "data": {"delta": "Hi!", "offset": 3},
            "source": _im_source(),
        },
    )

    assert result == {"success": True}
    forward.assert_awaited_once()
    kwargs = forward.await_args.kwargs
    assert kwargs["task_id"] == "runtime:local-device:runtime-375023196"
    assert kwargs["event"].content == "Hi!"
    assert kwargs["subtask_id"] == kwargs["event"].subtask_id > 0


@pytest.mark.asyncio
async def test_guided_im_message_gets_current_turn_output(monkeypatch):
    namespace = DeviceNamespace()
    forward = AsyncMock()
    monkeypatch.setattr(
        local_task_responses, "forward_event_to_channel_callbacks", forward
    )
    guided_source = {**_im_source(), "callback_id": "guided-message"}

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": "response.output_text.delta",
            "taskId": "runtime-375023196",
            "subtaskId": "active-turn",
            "data": {"delta": "Hi!", "offset": 3},
            "standInGuidanceSources": {"guided-message": guided_source},
        },
    )

    assert result == {"success": True}
    forward.assert_awaited_once()
    assert forward.await_args.kwargs["event"].content == "Hi!"
    assert forward.await_args.kwargs["task_id"] == (
        local_task_responses.runtime_local_task_callback_key(
            "local-device", "runtime-375023196", "guided-message"
        )
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("event_type", "event_data", "expected_type"),
    [
        (
            "response.reasoning_summary_text.delta",
            {"delta": "Inspecting the workspace"},
            "thinking",
        ),
        (
            "response.block.created",
            {
                "block": {
                    "id": "tool-1",
                    "type": "tool",
                    "tool_name": "Read",
                    "status": "pending",
                }
            },
            "block_created",
        ),
    ],
)
async def test_runtime_event_forwards_im_progress_events_to_channel_callbacks(
    monkeypatch,
    event_type,
    event_data,
    expected_type,
):
    namespace = DeviceNamespace()
    forward = AsyncMock()
    monkeypatch.setattr(
        local_task_responses, "forward_event_to_channel_callbacks", forward
    )

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": event_type,
            "taskId": "runtime-375023196",
            "subtaskId": "runtime-375023196",
            "data": event_data,
            "source": _im_source(),
        },
    )

    assert result == {"success": True}
    event = forward.await_args.kwargs["event"]
    assert event.type == expected_type
    if expected_type == "thinking":
        assert event.content == "Inspecting the workspace"
        assert event.data == {"thinking_kind": "reasoning_summary"}
    else:
        assert event.data["block"]["tool_name"] == "Read"


@pytest.mark.asyncio
async def test_runtime_event_completes_im_channel_callback_on_terminal_event(
    monkeypatch,
    runtime_notification_sender,
):
    """The native runtime reports its answer as ``data.value``, not a response body."""

    namespace = DeviceNamespace()
    registry = MagicMock()
    registry.handle_task_completed = AsyncMock()
    registry.get_service_by_name.return_value.accepts_runtime_source = AsyncMock(
        return_value=True
    )
    monkeypatch.setattr(local_task_responses, "get_callback_registry", lambda: registry)

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": "response.completed",
            "taskId": "runtime-375023196",
            "data": {
                "value": "Hi! What would you like to work on?",
                "valueOrigin": "final",
            },
            "source": _im_source(),
        },
    )

    assert result == {"success": True}
    registry.handle_task_completed.assert_awaited_once()
    kwargs = registry.handle_task_completed.await_args.kwargs
    assert kwargs["task_id"] == "runtime:local-device:runtime-375023196"
    assert kwargs["status"] == "COMPLETED"
    assert kwargs["result"] == {
        "value": "Hi! What would you like to work on?",
        "value_origin": "final",
    }
    runtime_notification_sender.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("delivered", [False, True])
async def test_stand_in_terminal_ack_only_includes_confirmed_external_send(
    monkeypatch, delivered
):
    registry = MagicMock()
    registry.get_service_by_name.return_value.accepts_runtime_source = AsyncMock(
        return_value=True
    )
    registry.handle_task_completed = AsyncMock(return_value=delivered)
    monkeypatch.setattr(local_task_responses, "get_callback_registry", lambda: registry)
    reply = await _relay_runtime_event(
        DeviceNamespace(),
        monkeypatch,
        {
            "event_type": "response.completed",
            "taskId": "assistant-conversation",
            "data": {"value": "done"},
            "source": {**_im_source(), "stand_in": True, "callback_id": "card"},
        },
    )
    expected = {"success": True}
    if delivered:
        expected.update(
            userId=7, standInMessagesSent=[{"channel": "dingtalk", "id": "card"}]
        )
    assert reply == expected


@pytest.mark.asyncio
async def test_runtime_waiting_result_preserves_terminal_metadata(
    monkeypatch,
    runtime_notification_sender,
):
    namespace = DeviceNamespace()
    registry = MagicMock()
    registry.handle_task_completed = AsyncMock()
    registry.get_service_by_name.return_value.accepts_runtime_source = AsyncMock(
        return_value=True
    )
    monkeypatch.setattr(local_task_responses, "get_callback_registry", lambda: registry)

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": "response.completed",
            "taskId": "runtime-375023196",
            "data": {
                "value": "",
                "valueOrigin": "empty",
                "stop_reason": "Need input",
                "silent_exit": True,
                "silent_exit_reason": "waiting_for_user_input",
            },
            "source": _im_source(),
        },
    )

    assert result == {"success": True}
    kwargs = registry.handle_task_completed.await_args.kwargs
    assert kwargs["result"] == {
        "value": "",
        "value_origin": "empty",
        "stop_reason": "Need input",
        "silent_exit": True,
        "silent_exit_reason": "waiting_for_user_input",
    }
    runtime_notification_sender.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_event_fails_im_channel_callback_on_failed_event(
    monkeypatch,
    runtime_notification_sender,
):
    """``response.failed`` must release the card instead of leaving it pending."""

    namespace = DeviceNamespace()
    registry = MagicMock()
    registry.handle_task_completed = AsyncMock()
    registry.get_service_by_name.return_value.accepts_runtime_source = AsyncMock(
        return_value=True
    )
    monkeypatch.setattr(local_task_responses, "get_callback_registry", lambda: registry)

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": "response.failed",
            "taskId": "runtime-375023196",
            "data": {"error": {"message": "model request timed out"}},
            "source": _im_source(),
        },
    )

    assert result == {"success": True}
    kwargs = registry.handle_task_completed.await_args.kwargs
    assert kwargs["status"] == "FAILED"
    assert kwargs["error"] == "model request timed out"
    runtime_notification_sender.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_event_skips_channel_callbacks_without_im_source(monkeypatch):
    namespace = DeviceNamespace()
    forward = AsyncMock()
    registry = MagicMock()
    registry.handle_task_completed = AsyncMock()
    monkeypatch.setattr(
        local_task_responses, "forward_event_to_channel_callbacks", forward
    )
    monkeypatch.setattr(local_task_responses, "get_callback_registry", lambda: registry)

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": "response.output_text.delta",
            "taskId": "runtime-375023196",
            "data": {"delta": "Hi!"},
        },
    )

    assert result == {"success": True}
    forward.assert_not_awaited()
    registry.handle_task_completed.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("event_type", "event_data", "expected_status", "expected_content"),
    [
        (
            "response.completed",
            {"value": "Codex finished the task"},
            "COMPLETED",
            "Codex finished the task",
        ),
        (
            "response.completed",
            {
                "response": {
                    "output": [
                        {
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": "Claude finished the task",
                                }
                            ]
                        }
                    ]
                }
            },
            "COMPLETED",
            "Claude finished the task",
        ),
        (
            "response.failed",
            {"error": {"message": "model request timed out"}},
            "FAILED",
            "model request timed out",
        ),
        (
            "response.incomplete",
            {"error": {"message": "turn cancelled"}},
            "CANCELLED",
            "turn cancelled",
        ),
        (
            "error",
            {"message": "Claude transport failed"},
            "FAILED",
            "Claude transport failed",
        ),
    ],
)
async def test_runtime_terminal_event_notifies_im_dispatcher(
    monkeypatch,
    runtime_notification_sender,
    event_type,
    event_data,
    expected_status,
    expected_content,
):
    namespace = DeviceNamespace()

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": event_type,
            "taskId": "runtime-375023196",
            "taskTitle": "分析线上问题",
            "data": event_data,
            "modelSelection": {
                "modelName": "deepseek-v4-pro-responses(public)",
                "modelType": "public",
                "options": {"reasoning": "medium"},
            },
        },
    )

    assert result == {"success": True}
    runtime_notification_sender.assert_awaited_once_with(
        user_id=7,
        address={
            "deviceId": "local-device",
            "localTaskId": "runtime-375023196",
            "modelSelection": {
                "modelName": "deepseek-v4-pro-responses(public)",
                "modelType": "public",
                "options": {"reasoning": "medium"},
            },
        },
        title="分析线上问题",
        status=expected_status,
        content=expected_content,
        source=None,
        notification_id=None,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("event_type", "event_data"),
    [
        ("response.output_text.delta", {"delta": "still running"}),
        ("response.completed", {"value": ""}),
        ("response.completed", {"response": {"output": []}}),
    ],
)
async def test_runtime_event_skips_non_terminal_or_empty_success_notifications(
    monkeypatch,
    runtime_notification_sender,
    event_type,
    event_data,
):
    namespace = DeviceNamespace()

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": event_type,
            "taskId": "runtime-375023196",
            "data": event_data,
        },
    )

    assert result == {"success": True}
    runtime_notification_sender.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_event_notifies_user_input_intervention(
    monkeypatch,
    runtime_notification_sender,
):
    namespace = DeviceNamespace()

    result = await _relay_runtime_event(
        namespace,
        monkeypatch,
        {
            "event_type": "response.completed",
            "taskId": "runtime-375023196",
            "data": {
                "value": "",
                "response": {"silent_exit_reason": "waiting_for_user_input"},
            },
        },
    )

    assert result == {"success": True}
    runtime_notification_sender.assert_awaited_once()
    assert (
        runtime_notification_sender.await_args.kwargs["status"] == "waiting_user_input"
    )


@pytest.mark.asyncio
async def test_runtime_notification_failure_does_not_break_wework_relay(
    monkeypatch,
    runtime_notification_sender,
):
    namespace = DeviceNamespace()
    sio = AsyncMock()
    runtime_notification_sender.side_effect = RuntimeError("DingTalk unavailable")
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "local-device"}),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(device_namespace, "get_sio", lambda: sio)

    result = await namespace.on_runtime_event(
        "device-sid",
        {
            "event": "response.completed",
            "payload": {
                "taskId": "runtime-375023196",
                "data": {"value": "Task finished"},
            },
        },
    )

    assert result == {"success": True}
    sio.emit.assert_awaited_once()
    assert sio.emit.await_args.args[0] == "runtime:event"


@pytest.mark.asyncio
async def test_runtime_event_projects_logical_id_but_publishes_runtime_route(
    monkeypatch,
):
    namespace = DeviceNamespace()
    sio = AsyncMock()
    forward = AsyncMock(return_value=[])
    publish = AsyncMock()
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(
            return_value={
                "user_id": 7,
                "device_id": "runtime-device",
                "logical_device_id": "app-device",
            }
        ),
    )
    monkeypatch.setattr(
        device_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(device_namespace, "get_sio", lambda: sio)
    monkeypatch.setattr(
        "app.services.wework_api.events.publish_runtime_event",
        publish,
    )
    monkeypatch.setattr(
        namespace._local_task_responses,
        "forward_runtime_event_to_channels",
        forward,
    )

    result = await namespace.on_runtime_event(
        "device-sid",
        {
            "event": "response.completed",
            "payload": {
                "deviceId": "runtime-device",
                "taskId": "runtime-task-1",
                "data": {"value": "done"},
            },
        },
    )

    assert result == {"success": True}
    relay_payload = sio.emit.await_args.args[1]
    relayed = relay_payload["payload"]
    assert relayed["deviceId"] == "app-device"
    assert relayed["device_id"] == "app-device"
    forward.assert_awaited_once_with(
        device_id="app-device",
        payload=relayed,
    )
    publish.assert_awaited_once_with(7, "runtime-device", relay_payload)


@pytest.mark.asyncio
@pytest.mark.parametrize("delivery", ["event", "terminal"])
@pytest.mark.parametrize(
    "message_type,metadata",
    [("agent_chunk", {}), ("agent_status", {}), ("text", {"kind": "task_ai_subagent"})],
)
async def test_device_runtime_event_persists_project_chat_before_browser_relay(
    monkeypatch,
    message_type,
    metadata,
    delivery,
):
    namespace = DeviceNamespace()
    calls: list[str] = []
    sio = AsyncMock()
    message = {
        "projectId": "project-1",
        "taskId": "task-1",
        "type": message_type,
        "content": "private process",
        "metadata": {**metadata, "private_prompt": "secret"},
        "runtimeAddress": {"deviceId": "device-1", "taskId": "private"},
        "traceRef": "opaque",
    }

    async def project_event(*args, **kwargs):
        calls.append("persist")
        return {
            "mode": "snapshot",
            "message": message,
        }

    async def emit(*args, **kwargs):
        calls.append("emit")

    sio.emit.side_effect = emit
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "device-1"}),
    )
    monkeypatch.setattr(device_namespace, "run_sync_in_executor", project_event)
    monkeypatch.setattr(device_namespace, "get_sio", lambda: sio)

    if delivery == "event":
        result = await namespace.on_runtime_event(
            "device-sid",
            {
                "event": "response.completed",
                "payload": {
                    "taskId": "runtime-task-1",
                    "data": {"value": "done"},
                },
            },
        )

        assert result == {"success": True}
        assert calls == ["persist", "emit", "emit"]
        assert sio.emit.await_args_list[1].args[0] == "runtime:event"
    else:
        result = await namespace.on_runtime_task_updated(
            "device-sid",
            {"localTaskId": "runtime-task-1", "status": "done", "content": "done"},
        )
        assert result == {"success": True, "notified": 0}
        assert calls == ["persist", "emit"]
    assert sio.emit.await_args_list[0].args[0] == (
        "wework:project_chat:message:created"
    )
    shared = sio.emit.await_args_list[0].args[1]
    assert shared["content"] == ""
    assert shared["metadata"] == {}
    assert shared["runtimeAddress"] is None
    assert shared["traceState"] == "restricted"
    assert message["content"] == "private process"


@pytest.mark.asyncio
async def test_device_runtime_events_preserve_socket_order(monkeypatch):
    namespace = DeviceNamespace()
    calls: list[str] = []
    first_persist_started = asyncio.Event()
    release_first_persist = asyncio.Event()
    sio = AsyncMock()

    async def project_event(_func, _device_id, payload, _user_id):
        event_name = payload["event"]
        calls.append(f"persist:{event_name}")
        if event_name == "response.block.created":
            first_persist_started.set()
            await release_first_persist.wait()
        return None

    async def emit(_event_name, payload, **_kwargs):
        calls.append(f"emit:{payload['event']}")

    sio.emit.side_effect = emit
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "device-1"}),
    )
    monkeypatch.setattr(device_namespace, "run_sync_in_executor", project_event)
    monkeypatch.setattr(device_namespace, "get_sio", lambda: sio)

    created = asyncio.create_task(
        namespace.on_runtime_event(
            "device-sid",
            {"event": "response.block.created", "payload": {}},
        )
    )
    await asyncio.wait_for(first_persist_started.wait(), timeout=1)
    updated = asyncio.create_task(
        namespace.on_runtime_event(
            "device-sid",
            {"event": "response.block.updated", "payload": {}},
        )
    )
    await asyncio.sleep(0)

    assert calls == ["persist:response.block.created"]

    release_first_persist.set()
    assert await asyncio.wait_for(created, timeout=1) == {"success": True}
    assert await asyncio.wait_for(updated, timeout=1) == {"success": True}
    assert calls == [
        "persist:response.block.created",
        "emit:response.block.created",
        "persist:response.block.updated",
        "emit:response.block.updated",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method,params,requested_timeout,expected_timeout",
    [
        ("runtime.tasks.create", {"message": "hello"}, None, 75),
        (
            "runtime.tasks.transcript.search",
            {"taskId": "runtime-1", "query": "needle"},
            120,
            120,
        ),
    ],
)
async def test_runtime_request_relays_to_device_runtime_rpc(
    monkeypatch, method, params, requested_timeout, expected_timeout
):
    namespace = WeworkRuntimeNamespace()
    runtime_rpc = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(
        wework_runtime_namespace.runtime_rpc_service,
        "call",
        runtime_rpc,
    )
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7}),
    )

    response = await namespace.on_runtime_request(
        "browser-sid",
        {
            "id": "req-1",
            "device_id": "cloud-device",
            "method": method,
            "params": params,
            **(
                {"timeout_seconds": requested_timeout}
                if requested_timeout is not None
                else {}
            ),
        },
    )

    assert response == {"id": "req-1", "ok": True, "result": {"accepted": True}}
    runtime_rpc.assert_awaited_once_with(
        user_id=7,
        device_id="cloud-device",
        method=method,
        payload=params,
        timeout_seconds=expected_timeout,
    )


@pytest.mark.asyncio
async def test_runtime_request_compresses_large_result_for_wework(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    namespace = WeworkRuntimeNamespace()
    runtime_rpc = AsyncMock(
        return_value={
            "success": True,
            "messages": [{"id": "m1", "content": "历史消息🙂" * 100000}],
        }
    )
    monkeypatch.setattr(
        wework_runtime_namespace.runtime_rpc_service,
        "call",
        runtime_rpc,
    )
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7}),
    )

    response = await namespace.on_runtime_request(
        "browser-sid",
        {
            "id": "req-1",
            "device_id": "cloud-device",
            "method": "runtime.tasks.transcript",
            "params": {"localTaskId": "runtime-1"},
        },
    )

    assert response["ok"] is True
    assert response["result"]["__runtimeRpcEncoding"] == "gzip+base64+json"
    encoded_response = json.dumps(
        response,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    assert len(encoded_response) < SOCKETIO_MAX_HTTP_BUFFER_SIZE


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,expected_code,expected_message",
    [
        (
            {"error": {"message": "Codex app server restart failed"}},
            "runtime_rpc_failed",
            "Codex app server restart failed",
        ),
        (
            {
                "code": "unsupported_method",
                "error": "Unsupported runtime RPC method: runtime.tasks.transcript.search",
            },
            "unsupported_method",
            "Unsupported runtime RPC method: runtime.tasks.transcript.search",
        ),
        (
            {"code": "  ", "error": "History could not be read"},
            "runtime_rpc_failed",
            "History could not be read",
        ),
        (
            {
                "error": {
                    "code": "transcript_search_failed",
                    "message": "History could not be read",
                }
            },
            "transcript_search_failed",
            "History could not be read",
        ),
    ],
)
async def test_runtime_request_rejects_executor_failure_envelope(
    monkeypatch, failure, expected_code, expected_message
):
    namespace = WeworkRuntimeNamespace()
    monkeypatch.setattr(
        wework_runtime_namespace.runtime_rpc_service,
        "call",
        AsyncMock(return_value={"success": False, **failure}),
    )
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7}),
    )

    response = await namespace.on_runtime_request(
        "browser-sid",
        {
            "id": "req-1",
            "device_id": "cloud-device",
            "method": "runtime.codex.app_server.restart",
            "params": {"ifIdle": True},
        },
    )

    assert response == {
        "id": "req-1",
        "ok": False,
        "error": {
            "code": expected_code,
            "message": expected_message,
            "retryable": False,
        },
    }


@pytest.mark.asyncio
async def test_runtime_request_preserves_stable_runtime_rpc_error(monkeypatch):
    namespace = WeworkRuntimeNamespace()
    monkeypatch.setattr(
        wework_runtime_namespace.runtime_rpc_service,
        "call",
        AsyncMock(
            side_effect=wework_runtime_namespace.RuntimeRpcError(
                "Device is offline",
                code="device_offline",
                retryable=True,
                details={"deviceId": "cloud-device"},
            )
        ),
    )
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7}),
    )

    response = await namespace.on_runtime_request(
        "browser-sid",
        {
            "id": "req-1",
            "device_id": "cloud-device",
            "method": "runtime.tasks.create",
            "params": {"message": "hello"},
        },
    )

    assert response == {
        "id": "req-1",
        "ok": False,
        "error": {
            "code": "device_offline",
            "message": "Device is offline",
            "retryable": True,
            "details": {"deviceId": "cloud-device"},
        },
    }


@pytest.mark.asyncio
async def test_runtime_request_preserves_executor_error_code(monkeypatch):
    namespace = WeworkRuntimeNamespace()
    monkeypatch.setattr(
        wework_runtime_namespace.runtime_rpc_service,
        "call",
        AsyncMock(
            return_value={
                "success": False,
                "error": {
                    "code": "workspace_not_git",
                    "message": "Workspace is not a Git repository",
                    "retryable": False,
                },
            }
        ),
    )
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7}),
    )

    response = await namespace.on_runtime_request(
        "browser-sid",
        {
            "id": "req-1",
            "device_id": "cloud-device",
            "method": "runtime.worktrees.preflight",
            "params": {"sourcePath": "/workspace/project"},
        },
    )

    assert response["error"] == {
        "code": "workspace_not_git",
        "message": "Workspace is not a Git repository",
        "retryable": False,
    }


@pytest.mark.asyncio
async def test_device_command_relay_resolves_logical_device_route(monkeypatch):
    from app.schemas.device import DeviceType
    from app.services.device.runtime_route import RuntimeRoute

    route = RuntimeRoute(
        logical_device_id="cloud-logical",
        runtime_device_id="runtime-cloud",
        runtime_instance_id="runtime-instance-1",
        device_type=DeviceType.CLOUD,
        socket_id="socket-1",
        online_info={"socket_id": "socket-1"},
    )
    monkeypatch.setattr(
        wework_runtime_namespace.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=route),
    )
    execute = AsyncMock(return_value={"success": True, "stdout": "/workspace"})
    monkeypatch.setattr(
        wework_runtime_namespace.local_device_command_service,
        "execute_command",
        execute,
    )
    monkeypatch.setattr(
        wework_runtime_namespace,
        "resolve_local_device_command",
        lambda *_args: SimpleNamespace(command="pwd"),
    )

    result = await wework_runtime_namespace.relay_ipc_request(
        user_id=7,
        device_id="cloud-logical",
        method="device.execute_command",
        params={"command_key": "pwd"},
        timeout_seconds=30,
    )

    assert result == {"success": True, "stdout": "/workspace"}
    execute.assert_awaited_once()
    assert execute.await_args.kwargs["device_id"] == "runtime-cloud"


@pytest.mark.asyncio
async def test_runtime_request_relays_device_command_nonzero_exit(monkeypatch):
    """A device command that runs but exits non-zero is a valid result.

    ``device.execute_command`` is a pass-through executor command: a
    ``success: False`` envelope means the command exited non-zero (e.g.
    ``git_is_worktree`` intentionally exits 1 on a non-git directory), not
    that the RPC transport failed. It must be relayed verbatim so the client
    can interpret the exit code, matching the local desktop IPC path.
    """

    namespace = WeworkRuntimeNamespace()
    command_result = {"success": False, "stdout": "false", "stderr": ""}
    monkeypatch.setattr(
        wework_runtime_namespace,
        "relay_ipc_request",
        AsyncMock(return_value=command_result),
    )
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7}),
    )

    response = await namespace.on_runtime_request(
        "browser-sid",
        {
            "id": "req-1",
            "device_id": "cloud-device",
            "method": "device.execute_command",
            "params": {"command_key": "git_is_worktree", "args": ["/home/ubuntu"]},
        },
    )

    assert response == {"id": "req-1", "ok": True, "result": command_result}


@pytest.mark.asyncio
async def test_runtime_request_requires_device_id(monkeypatch):
    namespace = WeworkRuntimeNamespace()
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7}),
    )

    response = await namespace.on_runtime_request(
        "browser-sid",
        {
            "id": "req-1",
            "method": "runtime.tasks.list",
            "params": {},
        },
    )

    assert response == {
        "id": "req-1",
        "ok": False,
        "error": {"code": "bad_request", "message": "device_id is required"},
    }


@pytest.mark.asyncio
async def test_project_chat_subscribe_joins_project_room_and_returns_history(
    monkeypatch,
):
    namespace = WeworkRuntimeNamespace()
    history = [{"sequenceNumber": 4, "messageId": "message-4"}]
    catch_up = [{"sequenceNumber": 5, "messageId": "message-5"}]
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "user_name": "Ada"}),
    )
    monkeypatch.setattr(namespace, "enter_room", AsyncMock())
    monkeypatch.setattr(
        wework_runtime_namespace,
        "run_sync_in_executor",
        AsyncMock(side_effect=[history, catch_up]),
    )

    response = await namespace.on_project_chat_subscribe(
        "browser-sid", {"projectId": "project-1", "afterSequence": 2}
    )

    assert response == {
        "ok": True,
        "result": {
            "messages": [*history, *catch_up],
            "currentUserId": "7",
            "latestSequence": 5,
        },
    }
    namespace.enter_room.assert_awaited_once_with(
        "browser-sid", "wework-project-chat:project:project-1"
    )
    calls = wework_runtime_namespace.run_sync_in_executor.await_args_list
    assert calls[0].args[2].after_sequence == 2
    assert calls[1].args[2].after_sequence == 4


@pytest.mark.asyncio
async def test_project_chat_send_broadcasts_only_its_task_room(monkeypatch):
    namespace = WeworkRuntimeNamespace()
    message = {
        "sequenceNumber": 5,
        "messageId": "message-5",
        "content": "hello",
        "metadata": {"mentions": [], "model": "private-model"},
    }
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "user_name": "Ada"}),
    )
    monkeypatch.setattr(namespace, "emit", AsyncMock())
    monkeypatch.setattr(
        wework_runtime_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value={"created": True, "message": message}),
    )

    response = await namespace.on_project_chat_message_send(
        "browser-sid",
        {
            "projectId": "project-1",
            "taskId": "task-1",
            "clientMessageId": "client-1",
            "content": "hello",
        },
    )

    assert response["result"] == message
    assert response["result"]["metadata"]["model"] == "private-model"
    assert namespace.emit.await_count == 1
    assert namespace.emit.await_args.args[1]["metadata"] == {"mentions": []}
    assert namespace.emit.await_args.args[1]["content"] == "hello"
    assert namespace.emit.await_args_list[0].kwargs["room"] == (
        "wework-project-chat:task:project-1:task-1"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "message_type,metadata,expected_content",
    [
        ("agent_chunk", {}, ""),
        ("agent_status", {}, ""),
        ("text", {"kind": "task_ai_subagent"}, ""),
        ("text", {"execution_dispatch": "comment_only"}, "Public conclusion"),
    ],
)
async def test_project_agent_room_projection_preserves_owner_acknowledgement(
    monkeypatch, message_type, metadata, expected_content
):
    namespace = WeworkRuntimeNamespace()
    message = {
        "messageId": "message",
        "projectId": "project-1",
        "type": message_type,
        "content": "Public conclusion",
        "metadata": {**metadata, "private_prompt": "secret"},
        "runtimeAddress": {"deviceId": "device-1", "taskId": "private"},
        "traceRef": "opaque",
    }
    monkeypatch.setattr(
        namespace, "get_session", AsyncMock(return_value={"user_id": 7})
    )
    monkeypatch.setattr(namespace, "emit", AsyncMock())
    monkeypatch.setattr(
        wework_runtime_namespace,
        "run_sync_in_executor",
        AsyncMock(return_value=message),
    )
    response = await namespace.on_project_chat_agent_start(
        "owner-sid",
        {
            "projectId": "project-1",
            "agentId": "12",
            "runtimeDeviceId": "device-1",
            "runtimeTaskId": "private",
        },
    )
    assert response == {"ok": True, "result": message}
    shared = namespace.emit.await_args.args[1]
    assert shared["content"] == expected_content
    assert "private_prompt" not in shared["metadata"]
    assert shared["runtimeAddress"] is None
    assert shared["traceState"] == "restricted"
    assert message["content"] == "Public conclusion"
    assert message["metadata"]["private_prompt"] == "secret"
    assert message["runtimeAddress"]["taskId"] == "private"


@pytest.mark.asyncio
async def test_project_chat_agent_start_creates_one_streaming_message(monkeypatch):
    namespace = WeworkRuntimeNamespace()
    message = {
        "sequenceNumber": 6,
        "messageId": "agent-message-6",
        "projectId": "project-1",
        "taskId": None,
        "status": "streaming",
    }
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "user_name": "Ada"}),
    )
    monkeypatch.setattr(namespace, "emit", AsyncMock())
    start = AsyncMock(return_value=message)
    monkeypatch.setattr(wework_runtime_namespace, "run_sync_in_executor", start)

    response = await namespace.on_project_chat_agent_start(
        "browser-sid",
        {
            "projectId": "project-1",
            "triggerMessageId": "message-5",
            "agentId": "12",
            "runtimeDeviceId": "device-1",
            "runtimeTaskId": "runtime-task-1",
        },
    )

    assert response == {"ok": True, "result": message}
    start.assert_awaited_once()
    namespace.emit.assert_awaited_once_with(
        "wework:project_chat:message:created",
        message,
        room="wework-project-chat:project:project-1",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "outcome", ["success", "forbidden", "configuration", "unexpected"]
)
@pytest.mark.parametrize("human_request_id", [None, "assigned-question"])
async def test_project_comment_execute_acknowledges_identity_and_failures(
    monkeypatch, outcome, human_request_id
):
    from fastapi import HTTPException

    from app.services.loop_item_executions.service import (
        WeworkRuntimeConfigurationError,
    )

    namespace = WeworkRuntimeNamespace()
    assert (
        namespace._event_handlers["wework:project_chat:comment:execute"]
        == "on_project_chat_comment_execute"
    )
    monkeypatch.setattr(
        namespace, "get_session", AsyncMock(return_value={"user_id": 7})
    )
    execute = AsyncMock(return_value=[])
    errors = {
        "forbidden": HTTPException(403, "Insufficient permission"),
        "configuration": WeworkRuntimeConfigurationError("Device unavailable"),
        "unexpected": RuntimeError("Internal failure"),
    }
    if outcome in errors:
        execute.side_effect = errors[outcome]
    monkeypatch.setattr(
        "app.services.project_chat.comment_execution.execute_comment", execute
    )
    result = await namespace.on_project_chat_comment_execute(
        "member-sid",
        {
            "projectId": "p",
            "taskId": "t",
            "triggerMessageId": "m",
            "userId": 1,
            "deviceId": "forged-device",
            **({"humanRequestId": human_request_id} if human_request_id else {}),
        },
    )
    assert execute.call_args.kwargs["user_id"] == 7
    request = execute.call_args.kwargs["request"]
    assert request.model_dump() == {
        "project_id": "p",
        "task_id": "t",
        "runner_selection": None,
        "trigger_message_id": "m",
        "attachment_ids": [],
        "human_request_id": human_request_id,
    }
    if outcome == "success":
        assert result == {"ok": True, "result": []}
    else:
        assert result["ok"] is False
        assert result["error"]["message"]


@pytest.mark.asyncio
async def test_project_comment_execution_requires_authentication(monkeypatch):
    namespace = WeworkRuntimeNamespace()
    monkeypatch.setattr(namespace, "get_session", AsyncMock(return_value={}))
    result = await namespace.on_project_chat_comment_execute("anonymous", {})
    assert result["ok"] is False
    assert result["error"]["code"] == "UNAUTHENTICATED"


@pytest.mark.asyncio
async def test_mcp_app_disconnect_uses_the_authenticated_owner_and_exact_instance(
    monkeypatch,
):
    namespace = WeworkRuntimeNamespace()
    rpc = AsyncMock(return_value={})
    monkeypatch.setattr(wework_runtime_namespace, "relay_ipc_request", rpc)
    monkeypatch.setattr(
        namespace, "get_session", AsyncMock(return_value={"user_id": 7})
    )
    params = {
        "address": {"taskId": "task"},
        "callId": "call",
        "sessionId": "instance",
        "method": "retain",
    }
    response = await namespace.on_runtime_request(
        "native-owner",
        {
            "id": "retain",
            "device_id": "device",
            "method": "runtime.mcp_apps.request",
            "params": params,
        },
    )
    assert response["ok"] is True
    await namespace.on_disconnect("native-owner")
    assert rpc.await_count == 2
    assert rpc.await_args.kwargs == {
        "user_id": 7,
        "device_id": "device",
        "method": "runtime.mcp_apps.request",
        "params": {
            **params,
            "address": {"taskId": "task", "deviceId": "device"},
            "method": "release",
        },
        "timeout_seconds": 75,
    }
