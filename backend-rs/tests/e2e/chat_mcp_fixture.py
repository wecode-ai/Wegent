# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Standalone stdio servers for Chat Shell fault isolation tests."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from mcp.types import CallToolResult, TextContent, Tool

_IMAGE_TOOL = "fixture__nanoBanana2-generate"
_RETRY_PROMPTS = ("quota", "recovered")
_EARLY_PROMPTS = ("early-one", "early-two")
_IMAGE_PROMPTS = (*_RETRY_PROMPTS, *_EARLY_PROMPTS, "unknown")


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
    serve(sys.argv[1], sys.argv[2])
