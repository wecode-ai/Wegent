# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace
from typing import AsyncIterator
from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient
from pytest_mock import MockerFixture

from executor_manager.routers import routers


class _FakeAsyncClient:
    async def post(self, url, json, headers=None):
        return SimpleNamespace(status_code=200, text="ok")


class _FakeClientContext:
    async def __aenter__(self):
        return _FakeAsyncClient()

    async def __aexit__(self, exc_type, exc, tb):
        return False


class _RecordingAsyncClient:
    def __init__(self, requests):
        self.requests = requests

    async def post(self, url, json, headers=None):
        self.requests.append((url, json, headers))
        return SimpleNamespace(status_code=200, text="ok")


class _RecordingClientContext:
    def __init__(self, requests):
        self.requests = requests

    async def __aenter__(self):
        return _RecordingAsyncClient(self.requests)

    async def __aexit__(self, exc_type, exc, tb):
        return False


@pytest.fixture(autouse=True)
def bound_callback(mocker):
    mocker.patch.object(
        routers,
        "get_sandbox_repository",
        return_value=mocker.Mock(
            load_callback_auth_tokens=mocker.AsyncMock(return_value=("callback-token",))
        ),
    )


@pytest.fixture
def client():
    with patch(
        "executor_manager.executors.docker.executor.subprocess.run",
        return_value=MagicMock(stdout="Docker version 27.0.0", returncode=0),
    ):
        from executor_manager.routers.routers import app

        return TestClient(app)


def _callback_request(authorization: str = "WegentExecutorBinding callback-token"):
    return SimpleNamespace(
        client=SimpleNamespace(host="127.0.0.1"),
        headers={"Authorization": authorization},
    )


class _FakeRecordingSpan:
    def is_recording(self):
        return True

    def set_attribute(self, key, value):
        pass


@pytest.mark.asyncio
async def test_callback_handler_logs_callback_summary_without_body(mocker):
    event_data = {
        "event_type": "response.output_text.delta",
        "task_id": 42,
        "subtask_id": 7,
        "validation_id": "validation-1",
        "delta": "hello",
    }
    http_request = _callback_request()
    mocked_info = mocker.patch.object(routers.logger, "info")
    mocker.patch.object(
        routers, "traced_async_client", return_value=_FakeClientContext()
    )
    mocker.patch.object(routers, "set_task_context")

    await routers.callback_handler(event_data, http_request)

    assert any(
        "[Callback] Summary:" in call.args[0]
        and "event_type=response.output_text.delta" in call.args[0]
        and "task_id=42" in call.args[0]
        for call in mocked_info.call_args_list
    )
    assert all("hello" not in call.args[0] for call in mocked_info.call_args_list)


@pytest.mark.asyncio
async def test_callback_handler_logs_executor_error_details(mocker):
    event_data = {
        "event_type": "error",
        "task_id": 42,
        "subtask_id": 7,
        "data": {
            "type": "error",
            "code": "runtime_error",
            "message": "interactive form proxy failed",
        },
    }
    http_request = _callback_request()
    mocked_warning = mocker.patch.object(routers.logger, "warning")
    mocker.patch.object(
        routers, "traced_async_client", return_value=_FakeClientContext()
    )
    mocker.patch.object(routers, "set_task_context")
    tracker = mocker.Mock()
    mocker.patch(
        "executor_manager.services.task_heartbeat_manager.get_running_task_tracker",
        return_value=tracker,
    )

    await routers.callback_handler(event_data, http_request)

    mocked_warning.assert_any_call(
        "[Callback] Executor error: task_id=%s, subtask_id=%s, " "code=%s, message=%s",
        42,
        7,
        "runtime_error",
        "interactive form proxy failed",
    )


@pytest.mark.asyncio
async def test_callback_handler_updates_validation_without_local_registry(mocker):
    event_data = {
        "event_type": "response.completed",
        "task_id": 42,
        "subtask_id": 1,
        "validation_id": "validation-1",
        "data": {
            "response": {
                "output": [
                    {
                        "content": [
                            {
                                "type": "output_text",
                                "text": '{"valid": true, "checks": []}',
                            }
                        ]
                    }
                ]
            }
        },
    }
    http_request = _callback_request()
    mocker.patch.object(
        routers, "traced_async_client", return_value=_FakeClientContext()
    )
    mocker.patch.object(routers, "set_task_context")
    update_status = mocker.patch.object(
        routers,
        "_update_validation_status_from_callback",
        new_callable=mocker.AsyncMock,
    )
    tracker = mocker.Mock()
    mocker.patch(
        "executor_manager.services.task_heartbeat_manager.get_running_task_tracker",
        return_value=tracker,
    )

    await routers.callback_handler(event_data, http_request)

    update_status.assert_awaited_once_with(
        "validation-1", "response.completed", event_data
    )
    tracker.remove_running_task.assert_called_once_with(42)


@pytest.mark.asyncio
async def test_validation_error_uses_executor_error_message(mocker):
    requests = []
    mocker.patch.object(
        routers,
        "traced_async_client",
        return_value=_RecordingClientContext(requests),
    )

    await routers._update_validation_status_from_callback(
        "validation-1",
        "error",
        {"data": {"type": "error", "message": "claude command not found"}},
    )

    assert len(requests) == 1
    url, payload, headers = requests[0]
    assert url.endswith("/api/shells/validation-status/validation-1")
    assert payload["valid"] is False
    assert payload["errorMessage"] == "claude command not found"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("route", "method"),
    [("/callback", "POST"), ("/executor/workspace/artifact", "GET")],
)
async def test_sensitive_route_skips_otel_body_capture(
    mocker: MockerFixture, route: str, method: str
) -> None:
    chunks_read = []

    async def body_chunks() -> AsyncIterator[bytes]:
        chunks_read.append(True)
        yield b"private contents"

    request = SimpleNamespace(
        url=SimpleNamespace(path=f"{routers.ROUTE_PREFIX}{route}"),
        headers={},
        method=method,
        client=SimpleNamespace(host="127.0.0.1"),
        query_params="",
        state=SimpleNamespace(),
        body=mocker.AsyncMock(return_value=b'{"delta":"secret"}'),
    )
    response = SimpleNamespace(
        status_code=200,
        headers={},
        body_iterator=body_chunks(),
        media_type="application/octet-stream",
    )
    call_next = mocker.AsyncMock(return_value=response)
    otel_config = SimpleNamespace(
        enabled=True,
        capture_request_body=True,
        capture_response_body=True,
        capture_response_headers=False,
    )

    mocker.patch.object(routers, "get_otel_config", return_value=otel_config)
    span = mocker.MagicMock()
    span.is_recording.return_value = True
    mocker.patch("opentelemetry.trace.get_current_span", return_value=span)
    mocker.patch("shared.telemetry.core.is_telemetry_enabled", return_value=True)
    log_body = mocker.patch.object(routers, "log_json_body")

    result = await routers.log_requests(request, call_next)

    assert result is response
    assert chunks_read == []
    request.body.assert_not_awaited()
    log_body.assert_not_called()
    assert all(
        call.args[0] != "http.response.body"
        for call in span.set_attribute.call_args_list
    )


@pytest.mark.asyncio
async def test_callback_failure_does_not_clear_running_task(mocker):
    event = {
        "event_type": "response.completed",
        "task_id": 42,
        "subtask_id": 7,
        "validation_id": "validation-1",
    }
    request = _callback_request()
    upstream = httpx.Response(503, json={"detail": "Database unavailable"})
    context = mocker.MagicMock()
    context.__aenter__.return_value.post = mocker.AsyncMock(return_value=upstream)
    mocker.patch.object(routers, "traced_async_client", return_value=context)
    update_validation = mocker.patch.object(
        routers, "_update_validation_status_from_callback"
    )
    get_tracker = mocker.patch(
        "executor_manager.services.task_heartbeat_manager.get_running_task_tracker"
    )

    response = await routers.callback_handler(event, request)

    assert response.status_code == 503
    assert response.body == upstream.content
    assert response.headers["content-type"] == "application/json"
    update_validation.assert_not_awaited()
    get_tracker.assert_not_called()


@pytest.mark.asyncio
async def test_callback_proxy_sends_internal_service_token(mocker) -> None:
    requests = []
    event = {"event_type": "error", "task_id": 42, "subtask_id": 7}
    mocker.patch.dict("os.environ", {"INTERNAL_SERVICE_TOKEN": "proxy-token"})
    mocker.patch(
        "executor_manager.services.task_heartbeat_manager.get_running_task_tracker"
    )
    mocker.patch.object(
        routers,
        "traced_async_client",
        return_value=_RecordingClientContext(requests),
    )
    mocker.patch.object(routers, "set_task_context")

    await routers.callback_handler(event, _callback_request())

    assert requests
    assert all(
        headers == {"Authorization": "Bearer proxy-token"} for _, _, headers in requests
    )


def test_callback_route_rejects_missing_token(client, mocker) -> None:
    repository = mocker.Mock(
        load_callback_auth_tokens=mocker.AsyncMock(return_value=("callback-token",))
    )
    mocker.patch.object(routers, "get_sandbox_repository", return_value=repository)

    response = client.post(
        f"{routers.ROUTE_PREFIX}/callback",
        json={"event_type": "error", "task_id": 42},
    )

    assert response.status_code == 401
    assert response.json() == {"detail": "Invalid authentication scheme"}


def test_callback_route_rejects_wrong_token(client, mocker) -> None:
    repository = mocker.Mock(
        load_callback_auth_tokens=mocker.AsyncMock(return_value=("callback-token",))
    )
    mocker.patch.object(routers, "get_sandbox_repository", return_value=repository)

    response = client.post(
        f"{routers.ROUTE_PREFIX}/callback",
        headers={"Authorization": "WegentExecutorBinding wrong-token"},
        json={"event_type": "error", "task_id": 42},
    )

    assert response.status_code == 401
    assert response.json() == {"detail": "Invalid authentication token"}


def test_callback_route_accepts_task_scoped_token(client, mocker) -> None:
    repository = mocker.Mock(
        load_callback_auth_tokens=mocker.AsyncMock(return_value=("callback-token",))
    )
    mocker.patch.object(routers, "get_sandbox_repository", return_value=repository)
    upstream_context = mocker.MagicMock()
    upstream_context.__aenter__.return_value.post = mocker.AsyncMock(
        return_value=httpx.Response(200, json={"status": "ok"})
    )
    mocker.patch.object(routers, "traced_async_client", return_value=upstream_context)
    mocker.patch.object(routers, "set_task_context")

    response = client.post(
        f"{routers.ROUTE_PREFIX}/callback",
        headers={"Authorization": "WegentExecutorBinding callback-token"},
        json={"event_type": "response.created", "task_id": 42, "subtask_id": 7},
    )

    assert response.status_code == 200


@pytest.mark.parametrize(
    ("executor_name", "expected_status"),
    [("archive-sandbox", 200), ("cloud-executor", 401)],
)
def test_sandbox_callback_is_bound_to_its_runtime(
    client, mocker, executor_name, expected_status
):
    async def load_tokens(task_id, expected_executor_name):
        assert task_id == 42
        return (
            "cloud-token",
            "sandbox-token" if expected_executor_name == "archive-sandbox" else None,
        )

    repository = mocker.Mock(load_callback_auth_tokens=load_tokens)
    mocker.patch.object(routers, "get_sandbox_repository", return_value=repository)
    upstream_context = mocker.MagicMock()
    upstream_post = mocker.AsyncMock(
        return_value=httpx.Response(200, json={"status": "ok"})
    )
    upstream_context.__aenter__.return_value.post = upstream_post
    mocker.patch.object(routers, "traced_async_client", return_value=upstream_context)

    response = client.post(
        f"{routers.ROUTE_PREFIX}/callback",
        headers={"Authorization": "WegentExecutorBinding sandbox-token"},
        json={
            "event_type": "response.created",
            "task_id": 42,
            "subtask_id": 7,
            "executor_name": executor_name,
        },
    )

    assert response.status_code == expected_status
    assert upstream_post.await_count == (1 if expected_status == 200 else 0)
