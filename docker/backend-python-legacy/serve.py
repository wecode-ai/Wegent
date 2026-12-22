# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0
"""Run the frozen Legacy HTTP app with Redis callbacks for device RPCs."""

import asyncio
import os
from contextlib import asynccontextmanager

import uvicorn

from app.core.socketio import initialize_socketio_server
from app.main import app
from app.mcp_server.server import _WEWORK_SPACE_MCP_SPEC, _build_mcp_app
from app.services.chat.webpage_ws_chat_emitter import init_ws_emitter
from app.services.loop_item_executions.wake import bind_socketio_loop

# Legacy's API-only lifespan skips the regular Socket.IO initialization. It
# still needs to consume ACKs for calls to devices connected to the gateway.
legacy_lifespan = app.router.lifespan_context
# Board tool discovery and non-native calls still use this internal transport.
board = _WEWORK_SPACE_MCP_SPEC
app.mount(board.mount_path, _build_mcp_app(board))


@asynccontextmanager
async def lifespan(application):
    async with (
        legacy_lifespan(application) as state,
        board.server.session_manager.run(),
    ):
        init_ws_emitter(initialize_socketio_server())
        bind_socketio_loop(asyncio.get_running_loop())
        yield state


app.router.lifespan_context = lifespan
uvicorn.run(
    app,
    host=os.getenv("LEGACY_BIND_HOST", "127.0.0.1"),
    port=int(os.getenv("PORT", "8000")),
    timeout_keep_alive=2400,
    timeout_graceful_shutdown=int(os.getenv("GRACEFUL_SHUTDOWN_TIMEOUT", "600")),
)
