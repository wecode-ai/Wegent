# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api.ws import device_namespace
from app.services.chat.storage import session_manager
from shared.models import ExecutionEvent


@pytest.fixture
def device_callback_stream(monkeypatch):
    """Keep event parsing and callback serialization real; isolate external I/O."""
    messages = asyncio.Queue()

    async def publish(channel, payload):
        assert channel == "callback:channel:2"
        messages.put_nowait({"type": "message", "data": payload.encode()})
        return 1

    redis_client = SimpleNamespace(publish=publish, aclose=AsyncMock())
    monkeypatch.setattr(
        session_manager._cache, "_get_client", AsyncMock(return_value=redis_client)
    )

    namespace = device_namespace.DeviceNamespace()
    monkeypatch.setattr(
        namespace,
        "get_session",
        AsyncMock(return_value={"user_id": 7, "device_id": "device-test"}),
    )
    monkeypatch.setattr(device_namespace, "run_sync_in_executor", AsyncMock())
    monkeypatch.setattr(device_namespace, "emit_response_api_event", AsyncMock())
    emitter = SimpleNamespace(emit=AsyncMock(), close=AsyncMock())
    monkeypatch.setattr(
        device_namespace, "WebSocketResultEmitter", lambda **kwargs: object()
    )
    monkeypatch.setattr(
        device_namespace, "StatusUpdatingEmitter", lambda **kwargs: emitter
    )
    monkeypatch.setattr(
        device_namespace, "forward_event_to_channel_callbacks", AsyncMock()
    )
    monkeypatch.setattr(namespace, "_publish_task_completed_event", AsyncMock())
    return SimpleNamespace(namespace=namespace, messages=messages)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("terminal_event", "terminal_data", "expected_type"),
    [
        ("response.completed", {"response": {"output": []}}, "done"),
        ("error", {"message": "runtime failed", "code": "runtime_error"}, "error"),
        ("response.incomplete", {"response": {"status": "incomplete"}}, "cancelled"),
    ],
)
async def test_device_events_reach_openapi_callback_stream(
    device_callback_stream, terminal_event, terminal_data, expected_type
):
    stream = device_callback_stream
    for event_type, data in [
        ("response.output_text.delta", {"delta": "hello"}),
        (terminal_event, terminal_data),
    ]:
        result = await stream.namespace._handle_responses_api_event(
            "sid-test",
            event_type,
            {"task_id": 1, "subtask_id": 2, "message_id": 3, "data": data},
        )
        assert result == {"success": True}

    assert stream.messages.qsize() == 2, "Device events must reach the callback channel"

    events = [
        ExecutionEvent.from_dict(json.loads(stream.messages.get_nowait()["data"]))
        for _ in range(2)
    ]
    assert [event.type for event in events] == ["chunk", expected_type]
    assert events[0].content == "hello"
    assert all(event.message_id == 3 for event in events)
    if expected_type == "error":
        assert events[-1].error == "runtime failed"
    assert 2 not in stream.namespace._subtask_locks


@pytest.mark.asyncio
async def test_device_lifecycle_event_does_not_publish_callback(device_callback_stream):
    stream = device_callback_stream
    result = await stream.namespace._handle_responses_api_event(
        "sid-test",
        "response.in_progress",
        {"task_id": 1, "subtask_id": 2, "data": {}},
    )

    assert result == {"success": True}
    assert stream.messages.empty()


@pytest.mark.asyncio
async def test_device_terminal_waits_for_delta_runtime_writeback(
    device_callback_stream, monkeypatch
):
    """A slow write-back must not let completion overtake the last text delta."""
    stream = device_callback_stream
    delta_started = asyncio.Event()
    release_delta = asyncio.Event()
    writebacks = []

    async def writeback(function, *args):
        if function is device_namespace._execution_runtime_event_sync:
            event_type = args[3]
            writebacks.append(event_type)
            if event_type == "response.output_text.delta":
                delta_started.set()
                await release_delta.wait()

    monkeypatch.setattr(device_namespace, "run_sync_in_executor", writeback)

    async def deliver(event_type, data):
        return await stream.namespace._handle_responses_api_event(
            "sid-test",
            event_type,
            {"task_id": 1, "subtask_id": 2, "message_id": 3, "data": data},
        )

    delta = asyncio.create_task(
        deliver("response.output_text.delta", {"delta": "tail"})
    )
    await asyncio.wait_for(delta_started.wait(), timeout=1)
    terminal = asyncio.create_task(
        deliver("response.completed", {"response": {"output": []}})
    )
    try:
        await asyncio.sleep(0)
        assert writebacks == ["response.output_text.delta"]
        assert stream.messages.empty()
    finally:
        release_delta.set()
        results = await asyncio.wait_for(asyncio.gather(delta, terminal), timeout=1)

    assert results == [{"success": True}, {"success": True}]
    events = [json.loads(stream.messages.get_nowait()["data"]) for _ in range(2)]
    assert [event["type"] for event in events] == ["chunk", "done"]
    assert events[0]["content"] == "tail"
    assert 2 not in stream.namespace._subtask_locks
