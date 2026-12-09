# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Background dispatch must release its request-owned SDK client."""

from unittest.mock import AsyncMock, patch

import httpx
import jwt
import pytest
from openai import APIConnectionError, APIStatusError, AsyncOpenAI

from app.core.config import settings
from app.services.execution.dispatcher import ExecutionDispatcher
from app.services.execution.router import CommunicationMode, ExecutionTarget
from shared.models import ExecutionRequest


@pytest.mark.asyncio
@pytest.mark.parametrize("is_subscription", [False, True])
@pytest.mark.parametrize(
    "outcome",
    [
        200,
        429,
        500,
        httpx.ConnectError,
        httpx.ReadTimeout,
        httpx.WriteError,
        httpx.RemoteProtocolError,
    ],
)
async def test_background_dispatch_closes_client_without_replaying(
    outcome, is_subscription: bool, monkeypatch
) -> None:
    """Use the production SDK retry policy and send each background POST once."""
    monkeypatch.setattr(settings, "INTERNAL_SERVICE_TOKEN", "service-token")
    requests = []
    clients = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if isinstance(outcome, type):
            raise outcome("dispatch result is uncertain", request=request)
        return httpx.Response(outcome, json={"id": "queued-response", "output": []})

    def build_client(**kwargs) -> AsyncOpenAI:
        client = AsyncOpenAI(
            **kwargs,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        )
        clients.append(client)
        return client

    dispatcher = ExecutionDispatcher()
    request = ExecutionRequest(
        task_id=101, subtask_id=202, user_id=303, is_subscription=is_subscription
    )
    target = ExecutionTarget(
        mode=CommunicationMode.HTTP_CALLBACK, url="http://executor-manager"
    )
    emitter = AsyncMock()
    try:
        with (
            patch("openai.AsyncOpenAI", side_effect=build_client),
            patch.object(
                dispatcher, "_sync_attachments_before_executor_dispatch", AsyncMock()
            ),
            patch(
                "app.services.execution.dispatcher.OpenAIRequestConverter.from_execution_request",
                return_value={"model": "test-model", "input": "hello"},
            ),
        ):
            if outcome == 200:
                await dispatcher._dispatch_http_callback(request, target, emitter)
                emitter.emit_start.assert_awaited_once()
            else:
                error_type = (
                    APIConnectionError if isinstance(outcome, type) else APIStatusError
                )
                with pytest.raises(error_type):
                    await dispatcher._dispatch_http_callback(request, target, emitter)
                emitter.emit_start.assert_not_awaited()

        assert len(requests) == 1
        authorization = requests[0].headers["authorization"]
        if is_subscription:
            assert (
                requests[0].headers["x-wegent-internal-authorization"]
                == "Bearer service-token"
            )
            scheme, token = authorization.split(" ", 1)
            assert scheme == "WegentExecutorBinding"
            claims = jwt.decode(
                token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
            )
            assert claims.pop("exp") > 0
            assert claims == {
                "type": "executor_binding",
                "task_id": 101,
                "subtask_id": 202,
                "user_id": 303,
            }
        else:
            assert authorization == "Bearer service-token"
        assert len(clients) == 1
        assert clients[0].is_closed()
    finally:
        for client in clients:
            await client.close()
        await dispatcher.http_client.aclose()
