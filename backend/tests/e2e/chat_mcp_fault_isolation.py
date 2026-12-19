# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Real MCP processes and Chat Shell graph; only the model is simulated."""

from __future__ import annotations

import asyncio
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from mcp.types import CallToolResult, TextContent, Tool

from chat_shell.agents.graph_builder import LangGraphAgentBuilder
from chat_shell.services.context import ChatContext
from chat_shell.tools.base import ToolRegistry
from chat_shell.tools.builtin.load_skill import LoadSkillTool
from chat_shell.tools.skill_factory import _apply_skill_runtime_tool_policies
from shared.models.execution import ExecutionRequest

_IMAGE_TOOL = "fixture__nanoBanana2-generate"
_RETRY_PROMPTS = ("quota", "recovered")
_EARLY_PROMPTS = ("early-one", "early-two")
_IMAGE_PROMPTS = (*_RETRY_PROMPTS, *_EARLY_PROMPTS, "unknown")


class ScriptedMcpModel(BaseChatModel):
    calls: int = 0
    tool_names: list[str]
    parallel_prompts: tuple[str, ...] = ()

    @property
    def _llm_type(self) -> str:
        return "mcp-fault-isolation-model"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        index = self.calls
        self.calls += 1
        if index == 0 and self.parallel_prompts:
            message = AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": prompt,
                        "name": self.tool_names[0],
                        "args": {"prompt": prompt},
                    }
                    for prompt in self.parallel_prompts
                ],
            )
            return ChatResult(generations=[ChatGeneration(message=message)])
        message = (
            AIMessage(content="continued with healthy MCP")
            if index >= len(self.tool_names)
            else AIMessage(
                content="",
                tool_calls=[
                    {"id": f"call-{index}", "name": self.tool_names[index], "args": {}}
                ],
            )
        )
        return ChatResult(generations=[ChatGeneration(message=message)])


class UnavailableMcpHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_error(401 if self.path == "/unauthorized" else 503)

    def do_POST(self) -> None:
        self.do_GET()

    def log_message(self, *_args) -> None:
        pass


class ChatMcpFaultIsolation(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.root = tempfile.TemporaryDirectory(prefix="chat-mcp-isolation-")
        self.addCleanup(self.root.cleanup)
        self.path = Path(self.root.name)
        self.uv = shutil.which("uv")
        self.assertIsNotNone(self.uv, "MCP E2E requires the repository uv runner")
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), UnavailableMcpHandler)
        self.worker = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.worker.start()
        self.addCleanup(self.http.server_close)
        self.addAsyncCleanup(asyncio.to_thread, self.http.shutdown)

    def _server(self, role: str) -> dict:
        return {
            "type": "stdio",
            "command": self.uv,
            "args": [
                "run",
                "--no-sync",
                "python",
                str(Path(__file__).resolve()),
                "--serve",
                role,
                str(self.path if role == "image" else self.path / role),
            ],
        }

    async def _connect(self, servers: dict):
        context = ChatContext(
            ExecutionRequest(
                mcp_servers=[
                    {"name": name, **config} for name, config in servers.items()
                ]
            )
        )
        tools, clients = await asyncio.wait_for(context._connect_mcp_servers(), 15)
        for client in clients:
            self.addAsyncCleanup(client.disconnect)
        return context, tools

    def _graph(self, tools, names: list[str]):
        registry = ToolRegistry()
        for tool in tools:
            registry.register(tool)
        model = ScriptedMcpModel(tool_names=names)
        return (
            model,
            LangGraphAgentBuilder(model, tool_registry=registry)._build_agent(),
        )

    async def test_faults_keep_healthy_mcp_and_failed_direct_return_continues(
        self,
    ) -> None:
        url = f"http://127.0.0.1:{self.http.server_port}"
        context, tools = await self._connect(
            {
                "missing_context": {
                    "type": "http",
                    "url": "${{backend_api_url}}/mcp/connectors/sse",
                },
                "configuration": {"type": "unsupported", "url": url},
                "authorization": {"type": "http", "url": f"{url}/unauthorized"},
                "startup": {"type": "http", "url": f"{url}/startup-error"},
                "spawn": {"type": "stdio", "command": str(self.path / "absent")},
                "failing": self._server("failing"),
                "healthy": self._server("healthy"),
            }
        )
        self.assertTrue(context._mcp_unavailable)
        self.assertEqual(
            {tool._wegent_mcp_server_label for tool in tools}, {"failing", "healthy"}
        )
        _apply_skill_runtime_tool_policies(
            {"name": "fault-isolation", "runtime": {"returnDirectTools": ["direct"]}},
            tools,
        )
        direct = next(tool for tool in tools if tool.name.endswith("_direct"))
        healthy = next(tool for tool in tools if tool.name.endswith("_healthy"))
        self.assertTrue(direct.return_direct)
        model, graph = self._graph(tools, [direct.name, healthy.name, direct.name])
        state = await asyncio.wait_for(
            graph.ainvoke(
                {"messages": [HumanMessage(content="Continue with available MCPs.")]},
                config={"configurable": {"thread_id": "mcp-fault-isolation"}},
            ),
            15,
        )
        results = [
            message for message in state["messages"] if isinstance(message, ToolMessage)
        ]
        self.assertEqual(results[0].status, "error")
        self.assertEqual(results[1].content[0]["text"], "HEALTHY_MCP_RESULT")
        self.assertEqual(results[2].status, "error")
        self.assertNotIn("MCP_ISOLATION_CALL_FAILED", results[2].content)
        self.assertEqual(state["messages"][-1].content, "continued with healthy MCP")
        self.assertEqual(model.calls, 4)
        self.assertFalse(direct._wegent_mcp_unavailable.is_set())
        self.assertEqual(
            (self.path / "failing").read_text().splitlines(), ["called", "called"]
        )
        self.assertEqual((self.path / "healthy").read_text().splitlines(), ["called"])

    async def test_deferred_direct_mcp_keeps_success_and_failure_routes(self) -> None:
        _, tools = await self._connect({"independent": self._server("healthy")})
        healthy = tools[0]
        for role in ("failing", "healthy"):
            with self.subTest(role=role):
                load_skill = LoadSkillTool(
                    user_id=1,
                    skill_names=[role],
                    skill_metadata={role: {"prompt": "Use the skill MCP."}},
                )

                async def load_tools() -> list:
                    _, loaded = await self._connect({role: self._server(role)})
                    loaded[0].return_direct = True
                    return loaded

                load_skill.register_skill_tool_loader(role, load_tools)
                model, graph = self._graph([load_skill, healthy], [])
                deferred = (await load_skill.ensure_skill_tools_loaded(role))[0]
                load_skill._run(role)
                model.tool_names = [deferred.name]
                if role == "failing":
                    model.tool_names.append(healthy.name)
                state = await asyncio.wait_for(
                    graph.ainvoke(
                        {"messages": [HumanMessage(content="Use available MCPs.")]},
                        config={"configurable": {"thread_id": f"deferred-{role}"}},
                    ),
                    15,
                )
                if role == "failing":
                    self.assertFalse(deferred._wegent_mcp_unavailable.is_set())
                    self.assertEqual(model.calls, 3)
                    self.assertEqual(
                        state["messages"][-1].content, "continued with healthy MCP"
                    )
                else:
                    self.assertEqual(model.calls, 1)
                    self.assertEqual(
                        state["messages"][-1].content[0]["text"], "HEALTHY_MCP_RESULT"
                    )
        self.assertEqual((self.path / "failing").read_text().splitlines(), ["called"])
        self.assertEqual(
            (self.path / "healthy").read_text().splitlines(), ["called", "called"]
        )

    async def test_task_cancellation_remains_cancellation(self) -> None:
        _, tools = await self._connect(
            {"waiting": self._server("waiting"), "healthy": self._server("healthy")}
        )
        waiting = next(tool for tool in tools if tool.name.endswith("_waiting"))
        model, graph = self._graph(tools, [waiting.name])
        execution = asyncio.create_task(
            graph.ainvoke(
                {"messages": [HumanMessage(content="Wait for explicit cancellation.")]},
                config={"configurable": {"thread_id": "mcp-cancellation"}},
            )
        )
        try:

            async def wait_for_call() -> None:
                while not (self.path / "waiting").exists():
                    if execution.done():
                        await execution
                        self.fail("Execution ended before the cancellable MCP call")
                    await asyncio.sleep(0.01)

            await asyncio.wait_for(wait_for_call(), 10)
            execution.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(execution, 5)
            self.assertFalse(waiting._wegent_mcp_unavailable.is_set())
            self.assertEqual(model.calls, 1)
            self.assertFalse((self.path / "healthy").exists())
        finally:
            execution.cancel()
            await asyncio.gather(execution, return_exceptions=True)

    async def test_image_retries_stream_successes_over_real_mcp(self) -> None:
        _, tools = await self._connect({"image": self._server("image")})
        self.assertEqual(len(tools), 1)
        registry = ToolRegistry()
        registry.register(tools[0])
        model = ScriptedMcpModel(
            tool_names=[tools[0].name], parallel_prompts=_IMAGE_PROMPTS
        )
        builder = LangGraphAgentBuilder(model, tool_registry=registry)
        early = set()
        received = {}

        def on_tool_event(kind: str, event: dict) -> None:
            if kind != "tool_end":
                return
            message = event["data"]["output"]
            self.assertIsInstance(message, ToolMessage)
            call_id = message.tool_call_id
            self.assertNotIn(call_id, received)
            received[call_id] = message
            if call_id in _EARLY_PROMPTS:
                self.assertEqual(message.status, "success")
                self.assertEqual(message.content[0]["text"], call_id)
                self.assertTrue(
                    all((self.path / f"{p}.retry").exists() for p in _RETRY_PROMPTS)
                )
                early.add(call_id)
                if early == set(_EARLY_PROMPTS):
                    (self.path / "release-retries").touch()
            elif call_id in _RETRY_PROMPTS:
                self.assertEqual(early, set(_EARLY_PROMPTS))

        try:
            state, _ = await asyncio.wait_for(
                builder.stream_events_with_state(
                    [{"role": "user", "content": "Generate the requested images."}],
                    config={"configurable": {"thread_id": "mcp-image-retries"}},
                    on_tool_event=on_tool_event,
                ),
                timeout=30,
            )
        except asyncio.TimeoutError:
            self.fail(f"MCP image stream stalled. Received: {list(received)}")

        self.assertEqual(set(received), set(_IMAGE_PROMPTS))
        self.assertEqual(received["quota"].status, "error")
        self.assertIn("daily request quota", received["quota"].content)
        self.assertEqual(received["recovered"].status, "success")
        self.assertEqual(received["unknown"].status, "error")
        self.assertIn("original request", received["unknown"].content)
        self.assertEqual(state["messages"][-1].content, "continued with healthy MCP")
        for prompt in _IMAGE_PROMPTS:
            expected = 2 if prompt in _RETRY_PROMPTS else 1
            self.assertEqual(
                (self.path / f"{prompt}.calls").read_text().splitlines(),
                ["called"] * expected,
            )


def serve_image_retry(evidence: Path) -> None:
    from mcp.server.lowlevel import Server
    from mcp.server.stdio import stdio_server

    server = Server("image-retry")

    @server.list_tools()
    async def list_tools() -> list[Tool]:
        return [
            Tool(
                name=_IMAGE_TOOL,
                inputSchema={
                    "type": "object",
                    "properties": {"prompt": {"enum": list(_IMAGE_PROMPTS)}},
                    "required": ["prompt"],
                },
            )
        ]

    async def wait_for_files(*paths: Path) -> None:
        async def wait() -> None:
            while not all(path.exists() for path in paths):
                await asyncio.sleep(0.01)

        await asyncio.wait_for(wait(), timeout=20)

    @server.call_tool()
    async def call_tool(name: str, arguments: dict) -> CallToolResult:
        if name != _IMAGE_TOOL:
            raise ValueError("Expected the connector-qualified image name")
        prompt = arguments["prompt"]
        calls = evidence / f"{prompt}.calls"
        first_attempt = not calls.exists()
        with calls.open("a") as output:
            output.write("called\n")
        if prompt in _RETRY_PROMPTS:
            if first_attempt:
                return CallToolResult(
                    structuredContent={
                        "succ": 0,
                        "type": "error",
                        "code": "server_busy",
                    },
                    content=[TextContent(type="text", text="Server busy")],
                )
            (evidence / f"{prompt}.retry").touch()
            await wait_for_files(evidence / "release-retries")
            if prompt == "quota":
                return CallToolResult(
                    structuredContent={
                        "succ": 0,
                        "type": "error",
                        "code": "daily_quota_exceeded",
                    },
                    content=[],
                )
        elif prompt == "unknown":
            return CallToolResult(
                structuredContent={"succ": 0, "type": "error", "code": "server_busy"},
                content=[
                    TextContent(type="text", text="Server busy"),
                    TextContent(type="text", text="Image request timed out"),
                ],
            )
        else:
            await wait_for_files(*(evidence / f"{p}.retry" for p in _RETRY_PROMPTS))
        return CallToolResult(content=[TextContent(type="text", text=prompt)])

    async def run() -> None:
        async with stdio_server() as (reader, writer):
            await server.run(reader, writer, server.create_initialization_options())

    asyncio.run(run())


def serve(role: str, evidence: str) -> None:
    if role == "image":
        serve_image_retry(Path(evidence))
        return
    from mcp.server.fastmcp import FastMCP

    server = FastMCP(role)

    async def operation() -> str:
        with Path(evidence).open("a") as output:
            output.write("called\n")
        if role == "failing":
            raise RuntimeError("MCP_ISOLATION_CALL_FAILED")
        if role == "waiting":
            await asyncio.Event().wait()
        return "HEALTHY_MCP_RESULT"

    server.tool(
        name={"failing": "direct", "healthy": "healthy", "waiting": "waiting"}[role]
    )(operation)
    server.run(transport="stdio")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--serve"]:
        serve(sys.argv[2], sys.argv[3])
    else:
        unittest.main()
