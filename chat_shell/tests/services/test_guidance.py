# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for Chat Shell guidance consumption."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool

from chat_shell.agents.graph_builder import LangGraphAgentBuilder
from chat_shell.services.chat_service import ChatService
from chat_shell.services.context import ChatContextResult
from chat_shell.services.guidance import (
    GuidanceConsumer,
    GuidanceItem,
    RemoteGuidanceQueueClient,
)
from chat_shell.services.streaming.core import StreamingState
from chat_shell.tools.base import ToolRegistry
from shared.models.execution import ExecutionRequest


class FakeGuidanceQueue:
    """In-memory guidance queue for consumer tests."""

    def __init__(self, item: GuidanceItem | None = None):
        self.item = item
        self.consume_calls: list[tuple[int, int]] = []
        self.expire_calls: list[tuple[int, int, bool]] = []

    async def consume(self, task_id: int, subtask_id: int) -> GuidanceItem | None:
        self.consume_calls.append((task_id, subtask_id))
        item = self.item
        self.item = None
        return item

    async def expire(
        self, task_id: int, subtask_id: int, *, cancelled: bool = False
    ) -> None:
        self.expire_calls.append((task_id, subtask_id, cancelled))

    async def close_if_empty(self, task_id: int, subtask_id: int) -> bool:
        return self.item is None


class FakeResponse:
    """Minimal HTTP response object for remote client tests."""

    def __init__(self, payload: dict):
        self.payload = payload

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict:
        return self.payload


class FakeHttpClient:
    """Records POST paths and returns queued responses."""

    def __init__(self, responses: list[FakeResponse]):
        self.responses = responses
        self.post_calls: list[str] = []

    async def post(self, path: str) -> FakeResponse:
        self.post_calls.append(path)
        return self.responses.pop(0)


@pytest.mark.asyncio
async def test_pre_model_hook_appends_guidance_human_message_and_emits_block():
    queue = FakeGuidanceQueue(GuidanceItem(guidance_id="g-1", message="Prefer tests."))
    emitter = AsyncMock()
    consumer = GuidanceConsumer(task_id=10, subtask_id=20, queue=queue, emitter=emitter)
    hook = consumer.create_pre_model_hook()

    messages = [SystemMessage(content="System"), HumanMessage(content="Original")]

    result = await hook({"messages": messages})

    llm_messages = result["llm_input_messages"]
    assert llm_messages[:-1] == messages
    assert isinstance(llm_messages[-1], HumanMessage)
    assert "Prefer tests." in llm_messages[-1].content
    assert queue.consume_calls == [(10, 20)]
    emitter.block_created.assert_awaited_once()
    block = emitter.block_created.await_args.args[0]
    assert block["type"] == "guidance"
    assert block["guidance_id"] == "g-1"
    assert block["content"] == "Prefer tests."
    assert block["status"] == "done"


@pytest.mark.asyncio
async def test_pre_model_hook_consumes_guidance_after_an_empty_read():
    queue = FakeGuidanceQueue()
    emitter = AsyncMock()
    consumer = GuidanceConsumer(task_id=10, subtask_id=20, queue=queue, emitter=emitter)
    hook = consumer.create_pre_model_hook()

    messages = [HumanMessage(content="Original")]

    first = await hook({"messages": messages})
    queue.item = GuidanceItem(guidance_id="g-1", message="Later.")
    second = await hook({"messages": messages})
    third = await hook({"messages": second["llm_input_messages"]})

    assert first == {}
    assert second["llm_input_messages"][:-1] == messages
    assert "Later." in second["llm_input_messages"][-1].content
    assert third == {}
    emitter.block_created.assert_awaited_once()


@pytest.mark.asyncio
async def test_guidance_arriving_during_final_model_call_continues_current_stream():
    queue = FakeGuidanceQueue()
    emitter = AsyncMock()
    consumer = GuidanceConsumer(task_id=10, subtask_id=20, queue=queue, emitter=emitter)
    model_inputs = []

    class Model(BaseChatModel):
        @property
        def _llm_type(self):
            return "guidance-test"

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            model_inputs.append(messages)
            if len(model_inputs) == 1:
                queue.item = GuidanceItem(guidance_id="g-1", message="Use three lines.")
            answer = "Original answer" if len(model_inputs) == 1 else "Shorter answer"
            return ChatResult(
                generations=[ChatGeneration(message=AIMessage(content=answer))]
            )

    builder = LangGraphAgentBuilder(
        llm=Model(),
        pre_model_hook=consumer.create_pre_model_hook(),
        should_continue=consumer.should_continue,
    )
    messages = [{"role": "user", "content": "Explain."}]
    output = "".join([token async for token in builder.stream_tokens(messages)])

    assert output == "Original answerShorter answer"
    assert len(model_inputs) == 2
    assert model_inputs[1][-2].content == "Original answer"
    assert "Use three lines." in model_inputs[1][-1].content
    emitter.block_created.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("return_direct", [False, True])
async def test_guidance_boundary_preserves_completed_tool_result(return_direct: bool):
    queue = FakeGuidanceQueue(
        GuidanceItem(guidance_id="g-1", message="Include the result.")
    )
    consumer = GuidanceConsumer(
        task_id=10, subtask_id=20, queue=queue, emitter=AsyncMock()
    )
    model_inputs = []

    @tool(return_direct=return_direct)
    def read_marker() -> str:
        """Return a marker from the tool."""
        if return_direct:
            queue.item = GuidanceItem(guidance_id="g-2", message="Use three lines.")
        return "tool result from this turn"

    class Model(BaseChatModel):
        @property
        def _llm_type(self):
            return "guidance-tool-test"

        def bind_tools(self, tools, **kwargs):
            return self

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            model_inputs.append(messages)
            if len(model_inputs) == 1:
                message = AIMessage(
                    content="",
                    tool_calls=[
                        {"name": "read_marker", "args": {}, "id": "call-marker"}
                    ],
                )
            else:
                message = AIMessage(content="Answer with marker")
            return ChatResult(generations=[ChatGeneration(message=message)])

    registry = ToolRegistry()
    registry.register(read_marker)
    builder = LangGraphAgentBuilder(
        llm=Model(),
        tool_registry=registry,
        pre_model_hook=consumer.create_pre_model_hook(),
        should_continue=consumer.should_continue,
    )
    messages = [{"role": "user", "content": "Read the marker."}]
    output = "".join([token async for token in builder.stream_tokens(messages)])

    assert output.endswith("Answer with marker")
    assert len(model_inputs) == 2
    assert any("Include the result." in message.content for message in model_inputs[0])
    tool_result = model_inputs[1][-2 if return_direct else -1]
    assert isinstance(tool_result, ToolMessage)
    assert tool_result.content == "tool result from this turn"
    if return_direct:
        assert "Use three lines." in model_inputs[1][-1].content
        assert queue.item is None


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True])
async def test_expire_pending_delegates_to_queue(cancelled):
    queue = FakeGuidanceQueue()
    consumer = GuidanceConsumer(
        task_id=10,
        subtask_id=20,
        queue=queue,
        emitter=AsyncMock(),
        is_cancelled=lambda: cancelled,
    )

    await consumer.expire_pending()
    await consumer.expire_pending()

    assert queue.expire_calls == [(10, 20, cancelled)]


@pytest.mark.asyncio
async def test_expire_pending_retries_after_a_temporary_queue_error():
    queue = AsyncMock()
    queue.expire.side_effect = [TimeoutError(), None]
    consumer = GuidanceConsumer(
        task_id=10, subtask_id=20, queue=queue, emitter=AsyncMock()
    )

    await consumer.expire_pending()
    await consumer.expire_pending()
    await consumer.expire_pending()

    assert queue.expire.await_count == 2


@pytest.mark.asyncio
async def test_authorization_preflight_expires_guidance_before_finalizing():
    queue = FakeGuidanceQueue(GuidanceItem(guidance_id="g-1", message="Keep it brief."))
    core = MagicMock(
        process_token=AsyncMock(return_value=True),
        is_cancelled=MagicMock(return_value=False),
    )
    state = StreamingState(task_id=10, subtask_id=20, user_id=1)
    request = ExecutionRequest(
        task_id=10,
        subtask_id=20,
        connector_authorization=[{"slug": "docs", "name": "Docs", "preflight": True}],
    )

    async def finalize() -> None:
        assert queue.expire_calls == [(10, 20, False)]

    core.finalize = AsyncMock(side_effect=finalize)
    with (
        patch(
            "chat_shell.services.chat_service.create_guidance_queue_client",
            return_value=queue,
        ),
        patch(
            "chat_shell.services.chat_service.ChatContext.prepare",
            AsyncMock(return_value=ChatContextResult()),
        ),
        patch("chat_shell.services.chat_service.ChatContext.cleanup", AsyncMock()),
        patch(
            "chat_shell.services.sandbox_attachment_sync.sync_chat_attachments_to_sandbox",
            AsyncMock(),
        ),
    ):
        await ChatService()._process_chat(request, core, state, AsyncMock())

    assert state.termination_reason == "connector_auth_required"
    assert queue.expire_calls == [(10, 20, False)]
    assert not queue.consume_calls
    core.finalize.assert_awaited_once()


@pytest.mark.asyncio
async def test_remote_guidance_queue_client_uses_internal_chat_guidance_endpoints():
    http_client = FakeHttpClient(
        [
            FakeResponse(
                {
                    "item": {
                        "guidance_id": "g-1",
                        "message": "Prefer examples.",
                    }
                }
            ),
            FakeResponse({"expired_ids": ["g-2"]}),
            FakeResponse({"expired_ids": ["g-3"]}),
            FakeResponse({"closed": True}),
        ]
    )
    client = RemoteGuidanceQueueClient(base_url="http://backend/api/internal")
    client._client = http_client

    item = await client.consume(task_id=10, subtask_id=20)
    await client.expire(task_id=10, subtask_id=20)
    await client.expire(task_id=10, subtask_id=20, cancelled=True)
    assert await client.close_if_empty(task_id=10, subtask_id=20)

    assert item == GuidanceItem(guidance_id="g-1", message="Prefer examples.")
    assert http_client.post_calls == [
        "/chat/guidance/10/20/consume?defer_applied=true",
        "/chat/guidance/10/20/expire",
        "/chat/guidance/10/20/expire?cancelled=true",
        "/chat/guidance/10/20/close-if-empty",
    ]


@pytest.mark.asyncio
async def test_langgraph_agent_builder_composes_caller_pre_model_hook():
    """The caller's hook is chained (not passed by identity) so the builder can
    append attempt-scoped guidance after it; the caller's hook still runs."""
    calls: list = []

    def pre_model_hook(state):
        calls.append(state)
        return {"llm_input_messages": [HumanMessage(content="hooked")]}

    builder = LangGraphAgentBuilder(llm=MagicMock(), pre_model_hook=pre_model_hook)

    with patch("chat_shell.agents.graph_builder.create_react_agent") as create_agent:
        builder._build_agent()

    chained = create_agent.call_args.kwargs["pre_model_hook"]
    assert chained is not pre_model_hook  # composed, not identity

    result = await chained({"messages": [HumanMessage(content="hi")]})
    assert calls  # the caller's hook was invoked inside the chain
    # No attempt guidance active -> the caller's model input is preserved.
    assert [m.content for m in result["llm_input_messages"]] == ["hooked"]


@pytest.mark.asyncio
async def test_langgraph_model_hook_replaces_previous_model_input_on_an_empty_read():
    consumer = GuidanceConsumer(
        task_id=10, subtask_id=20, queue=FakeGuidanceQueue(), emitter=AsyncMock()
    )
    builder = LangGraphAgentBuilder(
        llm=MagicMock(), pre_model_hook=consumer.create_pre_model_hook()
    )
    with patch("chat_shell.agents.graph_builder.create_react_agent") as create_agent:
        builder._build_agent()

    hook = create_agent.call_args.kwargs["pre_model_hook"]
    current = [HumanMessage(content="current turn history")]
    update = await hook(
        {"messages": current, "llm_input_messages": [HumanMessage(content="stale")]}
    )
    assert (update["llm_input_messages"] or current) == current
