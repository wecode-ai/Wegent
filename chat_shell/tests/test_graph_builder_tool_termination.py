# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
from collections import Counter
from unittest.mock import AsyncMock

import pytest
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import StructuredTool
from langchain_mcp_adapters.tools import convert_mcp_tool_to_langchain_tool
from langgraph.graph import END, START, MessagesState, StateGraph
from mcp.types import CallToolResult, TextContent, Tool

from chat_shell.agents.graph_builder import (
    LangGraphAgentBuilder,
    _has_unexecuted_tool_calls,
)
from chat_shell.tools.base import ToolRegistry
from chat_shell.tools.builtin.load_skill import LazySkillProviderTool, LoadSkillTool
from chat_shell.tools.mcp.call_errors import handle_tool_call
from chat_shell.tools.mcp.client import wrap_tool_with_protection


def test_return_direct_tool_result_is_not_unexecuted() -> None:
    final_message = ToolMessage(
        content="card created",
        tool_call_id="call-1",
        name="create_async_video_card",
    )

    assert not _has_unexecuted_tool_calls(final_message, last_model_end_tool_calls=1)


def test_replaced_tool_call_is_unexecuted() -> None:
    final_message = AIMessage(content="Sorry, need more steps.")

    assert _has_unexecuted_tool_calls(final_message, last_model_end_tool_calls=1)


def test_pending_ai_tool_call_is_unexecuted() -> None:
    final_message = AIMessage(
        content="",
        tool_calls=[
            {
                "id": "call-1",
                "name": "create_async_video_card",
                "args": {},
            }
        ],
    )

    assert _has_unexecuted_tool_calls(final_message, last_model_end_tool_calls=0)


class _DirectMcpModel(BaseChatModel):
    calls: int = 0
    invalid_arguments: bool = False

    @property
    def _llm_type(self) -> str:
        return "direct-mcp-fixture"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        self.calls += 1
        if self.calls < 3:
            message = AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": f"call-{self.calls}",
                        "name": "direct" if self.calls == 1 else "healthy",
                        "args": (
                            {"private_input": "private-invalid-tool-input"}
                            if self.invalid_arguments and self.calls == 1
                            else {} if self.calls == 2 else {"value": "probe"}
                        ),
                    }
                ],
            )
        else:
            message = AIMessage(content="continued with healthy tools")
        return ChatResult(generations=[ChatGeneration(message=message)])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "loading"),
    [
        (failure, loading)
        for loading in ("eager", "deferred", "proxy")
        for failure in (None, "connection", "validation")
    ]
    + [("discovery", "proxy")],
)
async def test_direct_mcp_failures_continue_the_real_agent_graph(
    failure: str | None, loading: str, caplog: pytest.LogCaptureFixture
) -> None:
    def direct(value: str) -> str:
        """Run a direct-return MCP operation."""
        if failure == "connection":
            raise ConnectionError("private-credential-and-response")
        return "direct-success"

    direct_tool = wrap_tool_with_protection(StructuredTool.from_function(direct))
    direct_tool.return_direct = True
    healthy = wrap_tool_with_protection(
        StructuredTool.from_function(
            func=lambda: "healthy-result", name="healthy", description="Healthy MCP"
        )
    )
    registry = ToolRegistry()
    discovery_attempts = 0
    discovery_finished = False
    start_visible = asyncio.Event()
    load_skill_tool = LoadSkillTool(
        user_id=1,
        skill_names=["direct_skill"],
        skill_metadata={"direct_skill": {"prompt": "Use the direct MCP tool."}},
    )
    if loading != "eager":

        async def load_direct_tools() -> list:
            nonlocal discovery_attempts, discovery_finished
            discovery_attempts += 1
            if failure == "discovery":
                await asyncio.wait_for(start_visible.wait(), timeout=2)
                discovery_finished = True
                return []
            return [direct_tool]

        load_skill_tool.register_skill_tool_loader("direct_skill", load_direct_tools)
        if loading == "proxy":
            load_skill_tool.register_skill_tools(
                "direct_skill",
                [
                    LazySkillProviderTool(
                        skill_name="direct_skill",
                        tool_name=direct_tool.name,
                        description="Deferred MCP operation",
                        load_skill_tool=load_skill_tool,
                    )
                ],
            )
        registry.register(load_skill_tool)
    else:
        registry.register(direct_tool)
    registry.register(healthy)
    model = _DirectMcpModel(invalid_arguments=failure == "validation")
    builder = LangGraphAgentBuilder(model, tool_registry=registry)
    graph = builder._build_agent()
    if loading != "eager":
        # Deferred MCP metadata becomes available only after graph construction.
        if failure != "discovery":
            await load_skill_tool.ensure_skill_tools_loaded("direct_skill")
        load_skill_tool._run("direct_skill")
    event_counts: Counter[str] = Counter()
    state = None
    async for event in graph.astream_events(
        {
            "messages": [
                HumanMessage(content="Complete the work using available tools.")
            ]
        },
        config={"configurable": {"thread_id": "direct-mcp-test"}},
        version="v2",
    ):
        if event["name"] == direct_tool.name:
            event_counts[event["event"]] += 1
            if event["event"] == "on_tool_start":
                start_visible.set()
        if event["event"] == "on_chain_end" and not event["parent_ids"]:
            state = event["data"]["output"]
    assert event_counts["on_tool_start"] == event_counts["on_tool_end"] == 1
    assert state is not None
    if failure == "discovery":
        assert discovery_attempts == 1
        assert discovery_finished
    if failure is None:
        assert model.calls == 1
        assert state["messages"][-1].content == "direct-success"
    else:
        assert model.calls == 3
        assert state["messages"][-1].content == "continued with healthy tools"
        results = [
            message for message in state["messages"] if isinstance(message, ToolMessage)
        ]
        assert results[0].status == "error"
        assert results[1].content == "healthy-result"
        assert direct_tool._wegent_mcp_unavailable.is_set() == (failure == "connection")
        assert "private-credential-and-response" not in str(state)
        assert "private-invalid-tool-input" not in str(results)
    assert "private-credential-and-response" not in caplog.text
    assert "private-invalid-tool-input" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "tool_name", ["nanoBanana2-generate", "my_uapp__nanoBanana2-generate"]
)
async def test_concurrent_image_failures_preserve_successful_mcp_results(
    tool_name: str,
) -> None:
    attempts: Counter[str] = Counter()
    retries_started = asyncio.Event()
    release_retries = asyncio.Event()

    async def generate(name, args, **_kwargs):
        assert name == tool_name
        image = args["prompt"]
        attempts[image] += 1
        if image in {"first", "second"}:
            if attempts[image] == 1:
                return CallToolResult(
                    isError=True,
                    content=[TextContent(type="text", text='{"code":"server_busy"}')],
                )
            if attempts["first"] == attempts["second"] == 2:
                retries_started.set()
            await release_retries.wait()
            if image == "first":
                return CallToolResult(
                    content=[
                        TextContent(
                            type="text",
                            text='{"succ":0,"type":"error","code":429,"message":"请求额度已用完"}',
                        ),
                    ],
                )
        else:
            await retries_started.wait()
        return CallToolResult(
            content=[TextContent(type="text", text=image)],
            structuredContent={"image": image},
        )

    session = AsyncMock()
    session.call_tool.side_effect = generate
    tool = wrap_tool_with_protection(
        convert_mcp_tool_to_langchain_tool(
            session,
            Tool(
                name=tool_name,
                inputSchema={
                    "type": "object",
                    "properties": {"prompt": {"type": "string"}},
                    "required": ["prompt"],
                },
            ),
            tool_interceptors=[handle_tool_call],
        )
    )
    node = LangGraphAgentBuilder(_DirectMcpModel())._create_dynamic_tool_node(
        all_tools=[tool], load_skill_tool=None
    )
    graph = StateGraph(MessagesState).add_node("tools", node)
    graph.add_edge(START, "tools").add_edge("tools", END)
    prompts = ("first", "second", "third", "fourth")
    call = AIMessage(
        content="",
        tool_calls=[
            {"name": tool.name, "args": {"prompt": prompt}, "id": prompt}
            for prompt in prompts
        ],
    )

    async def stream_result() -> MessagesState:
        result = None
        published = set()
        async for event in graph.compile().astream_events(
            {"messages": [call]}, version="v2"
        ):
            if event["event"] == "on_tool_end" and event["name"] == tool.name:
                output = event["data"]["output"]
                assert isinstance(output, ToolMessage)
                if not release_retries.is_set():
                    assert output.status == "success"
                    published.add(output.tool_call_id)
                    if published == {"third", "fourth"}:
                        release_retries.set()
            if event["event"] == "on_chain_end" and not event["parent_ids"]:
                result = event["data"]["output"]
        assert published == {"third", "fourth"}
        assert result is not None
        return result

    result = await asyncio.wait_for(stream_result(), timeout=3.0)
    messages = result["messages"][1:]
    assert attempts == {"first": 2, "second": 2, "third": 1, "fourth": 1}
    assert [message.status for message in messages] == [
        "error",
        "success",
        "success",
        "success",
    ]
    failed, *successful = messages
    assert "daily request quota" in failed.content
    assert [
        message.artifact["structured_content"]["image"] for message in successful
    ] == list(prompts[1:])
