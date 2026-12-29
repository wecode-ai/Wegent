# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Wegent Backend MCP Server.

This module provides MCP servers for Wegent Backend with these endpoints:
- /mcp/knowledge - Knowledge MCP module root
  - /mcp/knowledge/sse - Knowledge MCP streamable HTTP transport endpoint
- /mcp/knowledge-external - Trusted external knowledge integration MCP root
  - /mcp/knowledge-external/sse - External knowledge MCP streamable HTTP transport endpoint
New MCP servers should follow /mcp/<name>/sse for streamable HTTP transport.

The MCP Server uses FastMCP with HTTP Streamable transport and integrates
with the existing FastAPI application.

The knowledge MCP server uses a decorator-based auto-registration system:
- FastAPI endpoints marked with @mcp_tool decorator are automatically registered
- Parameters and response schemas are extracted from endpoint signatures
- This eliminates code duplication between REST API and MCP implementations
"""

import contextvars
import logging
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, replace
from inspect import isawaitable, iscoroutinefunction
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, Optional, Protocol

from fastapi import FastAPI, Request
from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.types import ASGIApp, Receive, Scope, Send

from app.core.config import settings
from app.mcp_server.auth import (
    MCPAuthInfo,
    TaskTokenInfo,
    authenticate_mcp_token,
    extract_token_from_header,
)
from app.mcp_server.context import (
    MCPRequestContext,
    reset_mcp_context,
    set_mcp_context,
)

logger = logging.getLogger(__name__)

MCP_TRANSPORT_METHODS = ["GET", "POST", "DELETE", "OPTIONS"]
KNOWLEDGE_MCP_MOUNT_PATH = "/mcp/knowledge"
KNOWLEDGE_MCP_TRANSPORT_PATH = "/sse"
EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH = "/mcp/knowledge-external"
EXTERNAL_KNOWLEDGE_MCP_TRANSPORT_PATH = "/sse"
EXTERNAL_KNOWLEDGE_PUBLIC_PATHS = frozenset({"", "/", "/health"})


@dataclass(frozen=True)
class McpAppSpec:
    name: str
    service_name: str
    mount_path: str
    transport_path: str
    server: "StreamableMcpServer"
    token_context: contextvars.ContextVar[Optional[TaskTokenInfo]]
    log_prefix: str
    include_root_metadata: bool = True
    allow_user_token: bool = False
    transport_methods: tuple[str, ...] = tuple(MCP_TRANSPORT_METHODS)


class StreamableMcpServer(Protocol):
    """Anything exposing a streamable-HTTP app plus its session manager."""

    @property
    def session_manager(self) -> Any: ...

    def streamable_http_app(self) -> Starlette: ...


@dataclass(frozen=True)
class CustomMcpAppSpec:
    """MCP app registered by a deployment-specific extension."""

    name: str
    mount_path: str
    transport_path: str
    build_app: Callable[[str], Starlette]


_custom_mcp_app_specs: dict[str, CustomMcpAppSpec] = {}


def register_custom_mcp_app(spec: CustomMcpAppSpec) -> None:
    """Register or replace a deployment-specific MCP app before startup."""
    _custom_mcp_app_specs[spec.name] = spec


@dataclass(frozen=True)
class ExternalKnowledgeUser:
    id: int
    user_name: str
    document_download_exempt: bool = False


ExternalKnowledgeAuthHandler = Callable[
    [Optional[str], Request],
    Optional[ExternalKnowledgeUser] | Awaitable[Optional[ExternalKnowledgeUser]],
]


class EmptyPathToSlashMiddleware:
    """Normalize empty subpaths to '/' to avoid redirect_slashes on mounted apps."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") in {"http", "websocket"} and scope.get("path") == "":
            updated_scope = dict(scope)
            updated_scope["path"] = "/"
            if updated_scope.get("raw_path", b"") == b"":
                updated_scope["raw_path"] = b"/"
            scope = updated_scope

        await self.app(scope, receive, send)


class _ASGIPathAdapter:
    """Adapt an ASGI app to a fixed internal path."""

    def __init__(self, app: ASGIApp, target_path: str = "/") -> None:
        self.app = app
        self.target_path = target_path
        self.target_raw_path = target_path.encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        forwarded_scope = dict(scope)
        forwarded_scope["path"] = self.target_path
        forwarded_scope["raw_path"] = self.target_raw_path
        await self.app(forwarded_scope, receive, send)


def _build_transport_security_settings() -> TransportSecuritySettings:
    if not settings.MCP_ENABLE_DNS_REBINDING_PROTECTION:
        return TransportSecuritySettings(enable_dns_rebinding_protection=False)

    allowed_hosts = settings.MCP_ALLOWED_HOSTS
    if not allowed_hosts:
        logger.warning(
            "MCP DNS rebinding protection enabled but MCP_ALLOWED_HOSTS is empty. "
            "Disabling protection to avoid blocking all requests."
        )
        return TransportSecuritySettings(enable_dns_rebinding_protection=False)

    return TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=allowed_hosts,
        allowed_origins=settings.MCP_ALLOWED_ORIGINS,
    )


# ============== Knowledge MCP Server ==============
# Provides knowledge base management tools
# Available via Skill configuration
# Uses decorator-based auto-registration from @mcp_tool decorated endpoints

knowledge_mcp_server = FastMCP(
    "wegent-knowledge-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)

external_knowledge_mcp_server = FastMCP(
    "wegent-knowledge-external-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)

# Store for knowledge MCP request context (used by McpAppSpec)
_knowledge_request_token_info: contextvars.ContextVar[Optional[TaskTokenInfo]] = (
    contextvars.ContextVar("_knowledge_request_token_info", default=None)
)

# Flag to track if tools have been registered
_knowledge_tools_registered = False

_external_knowledge_request_user: contextvars.ContextVar[
    Optional[ExternalKnowledgeUser]
] = contextvars.ContextVar("_external_knowledge_request_user", default=None)
_external_knowledge_request_mount_path: contextvars.ContextVar[Optional[str]] = (
    contextvars.ContextVar("_external_knowledge_request_mount_path", default=None)
)
_external_knowledge_tools_registered = False


def _default_external_auth_handler(
    token: Optional[str], request: Request
) -> Optional[ExternalKnowledgeUser]:
    """Resolve a user-generated personal API key to its owner.

    The API key remains the authentication factor. A non-empty X-User-Name is a
    product-approved capability marker for the external KB download tool only;
    its effect is carried in the short-lived document token rather than trusted
    again by the later binary-file request.
    """
    if not token:
        return None

    from app.core.auth_utils import verify_api_key
    from app.db.session import SessionLocal

    db = SessionLocal()
    try:
        user = verify_api_key(db, token, update_last_used_at=False)
        if user is None:
            return None
        return ExternalKnowledgeUser(
            id=user.id,
            user_name=user.user_name,
            document_download_exempt=bool(
                request.headers.get("X-User-Name", "").strip()
            ),
        )
    finally:
        db.close()


_external_auth_handler = _default_external_auth_handler


def set_external_knowledge_auth_handler(
    handler: ExternalKnowledgeAuthHandler,
) -> None:
    """Replace external knowledge MCP user authentication.

    Deployments can provide a handler that resolves the user from enterprise
    gateway headers, custom tokens, or any other trusted auth mechanism.
    The handler must return None when authentication fails.
    """
    global _external_auth_handler
    _external_auth_handler = handler


async def _resolve_external_knowledge_user(
    token: Optional[str], request: Request
) -> Optional[ExternalKnowledgeUser]:
    """Resolve external MCP user without blocking the ASGI event loop."""
    if iscoroutinefunction(_external_auth_handler):
        result = await _external_auth_handler(token, request)
    else:
        result = await run_in_threadpool(_external_auth_handler, token, request)

    if isawaitable(result):
        return await result
    return result


def _register_knowledge_tools() -> None:
    """Register knowledge tools from @mcp_tool decorated endpoints.

    This function imports the knowledge tools module to trigger decorator
    registration, then registers all collected tools to the knowledge MCP server.
    """
    global _knowledge_tools_registered
    if _knowledge_tools_registered:
        return

    # Import MCP tools module to trigger @mcp_tool decorator registration
    # The decorators will add tools to the global registry
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import (  # noqa: F401 side-effect: triggers @mcp_tool registration
        knowledge,
    )

    # Register all collected tools to the knowledge server
    count = register_tools_to_server(knowledge_mcp_server, "knowledge")
    logger.info(f"[MCP:Knowledge] Registered {count} tools from decorated endpoints")

    _knowledge_tools_registered = True


def ensure_knowledge_tools_registered() -> None:
    """Ensure knowledge MCP tools are registered.

    This should be called during application startup to register
    all @mcp_tool decorated endpoints as MCP tools.
    """
    _register_knowledge_tools()


def _register_external_knowledge_tools() -> None:
    """Register external knowledge tools."""
    global _external_knowledge_tools_registered
    if _external_knowledge_tools_registered:
        return

    from app.mcp_server.tools import knowledge_external  # noqa: F401

    logger.info("[MCP:KnowledgeExternal] Registered external knowledge tools")
    _external_knowledge_tools_registered = True


def ensure_external_knowledge_tools_registered() -> None:
    """Ensure external knowledge MCP tools are registered."""
    _register_external_knowledge_tools()


_KNOWLEDGE_MCP_SPEC = McpAppSpec(
    name="knowledge",
    service_name="wegent-knowledge-mcp",
    mount_path=KNOWLEDGE_MCP_MOUNT_PATH,
    transport_path=KNOWLEDGE_MCP_TRANSPORT_PATH,
    server=knowledge_mcp_server,
    token_context=_knowledge_request_token_info,
    log_prefix="Knowledge",
    include_root_metadata=True,
)

MCP_APP_SPECS = (_KNOWLEDGE_MCP_SPEC,)
MCP_CONTEXT_SERVER_NAMES = frozenset({"knowledge"})


def _mounted_specs() -> tuple[McpAppSpec, ...]:
    return tuple(MCP_APP_SPECS)


def get_mcp_lifespan_servers() -> tuple[tuple[str, StreamableMcpServer], ...]:
    """Return every MCP server whose transport is mounted by the backend.

    Mounted Starlette applications do not receive lifespan events from their
    parent application.  The backend lifespan therefore owns the shared
    FastMCP session managers.  Deriving this list from ``MCP_APP_SPECS`` keeps
    transport registration and lifecycle ownership on the same source of
    truth.
    """

    servers = [(spec.log_prefix, spec.server) for spec in _mounted_specs()]
    if settings.EXTERNAL_KNOWLEDGE_MCP_ENABLED:
        servers.append(("ExternalKnowledge", external_knowledge_mcp_server))
    return tuple(servers)


@asynccontextmanager
async def mcp_session_managers_lifespan() -> AsyncIterator[None]:
    """Run all mounted MCP session managers for one backend lifespan."""

    async with AsyncExitStack() as stack:
        for server_name, mcp_server in get_mcp_lifespan_servers():
            await stack.enter_async_context(mcp_server.session_manager.run())
            logger.info("[MCP:%s] Session manager started", server_name)
        yield


def _build_root_metadata(spec: McpAppSpec) -> Dict[str, Any]:
    metadata = {
        "service": spec.service_name,
        "transport": "streamable-http",
        "endpoints": {
            "mcp": f"{spec.mount_path}{spec.transport_path}",
            "health": f"{spec.mount_path}/health",
        },
    }
    return metadata


def _build_mcp_app(spec: McpAppSpec) -> Starlette:
    """Create a Starlette app for a streamable-http MCP server.

    IMPORTANT: This function creates a lifespan that initializes the MCP
    session manager's task group. Without this, the streamable_http_app
    will fail with "RuntimeError: Task group is not initialized" when
    multiple requests arrive concurrently.

    See: https://github.com/modelcontextprotocol/python-sdk/pull/1669
    """
    # Ensure tools are registered before creating the app
    if spec.name == "knowledge":
        ensure_knowledge_tools_registered()

    @asynccontextmanager
    async def lifespan(app: Starlette) -> AsyncIterator[None]:
        """Lifespan context manager that initializes MCP session manager.

        The session_manager.run() context manager initializes the task group
        required for streamable HTTP transport. Without this, concurrent
        requests will fail with "Task group is not initialized" error.
        """
        async with spec.server.session_manager.run():
            yield

    async def health_check(request: Request) -> JSONResponse:
        return JSONResponse({"status": "healthy", "service": spec.service_name})

    async def root_metadata(request: Request) -> JSONResponse:
        return JSONResponse(_build_root_metadata(spec))

    async def auth_middleware(request: Request, call_next):
        """Middleware to extract and validate task token.

        Sets MCPRequestContext for the request scope, enabling decorator-based
        tools to access authentication info via context accessors.
        """
        auth_header = request.headers.get("authorization", "")
        token = extract_token_from_header(auth_header)

        token_info: Optional[TaskTokenInfo] = None
        auth_info: Optional[MCPAuthInfo] = None
        mcp_ctx_token = None

        if token:
            auth_info = await run_in_threadpool(
                authenticate_mcp_token, token, allow_user_token=spec.allow_user_token
            )
            if auth_info:
                logger.debug(
                    "[MCP:%s] Authenticated: type=%s, task=%s, subtask=%s, user=%s",
                    spec.log_prefix,
                    auth_info.auth_type,
                    auth_info.task_id,
                    auth_info.subtask_id,
                    auth_info.user_name,
                )
                if auth_info.auth_type == "task":
                    token_info = auth_info.task_identity
                # Set MCPRequestContext for decorator-based tools
                if spec.name in MCP_CONTEXT_SERVER_NAMES:
                    mcp_ctx = MCPRequestContext(
                        token_info=auth_info,
                        tool_name="",  # Will be set by tool invocation
                        server_name=spec.name,
                    )
                    mcp_ctx_token = set_mcp_context(mcp_ctx)
            else:
                logger.warning("[MCP:%s] Invalid task token", spec.log_prefix)

        # Set token info in spec's context var
        ctx_token = spec.token_context.set(token_info)
        try:
            response = await call_next(request)
            return response
        finally:
            spec.token_context.reset(ctx_token)
            # Reset MCPRequestContext after request completes
            if mcp_ctx_token:
                reset_mcp_context(mcp_ctx_token)

    routes = [
        Route("/health", health_check, methods=["GET"]),
        Route(
            spec.transport_path,
            endpoint=_ASGIPathAdapter(
                spec.server.streamable_http_app(),
                target_path="/",
            ),
            methods=list(spec.transport_methods),
        ),
    ]

    if spec.include_root_metadata and spec.transport_path != "/":
        routes.insert(0, Route("/", root_metadata, methods=["GET"]))

    base_app = Starlette(debug=False, routes=routes, lifespan=lifespan)

    from starlette.middleware.base import BaseHTTPMiddleware

    class AuthMiddleware(BaseHTTPMiddleware):
        async def dispatch(self, request, call_next):
            return await auth_middleware(request, call_next)

    base_app.add_middleware(AuthMiddleware)
    base_app.add_middleware(EmptyPathToSlashMiddleware)

    return base_app


def _build_external_knowledge_mcp_app(
    mount_path: str = EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH,
) -> Starlette:
    """Create Starlette app for trusted external knowledge integrations."""
    from app.mcp_server.external_knowledge_app import build_external_knowledge_mcp_app

    return build_external_knowledge_mcp_app(mount_path)


def _create_knowledge_mcp_app() -> Starlette:
    """Create Starlette app for knowledge MCP server."""
    return _build_mcp_app(_KNOWLEDGE_MCP_SPEC)


def register_mcp_apps(app: FastAPI, mount_prefix: str = "") -> None:
    """Register all MCP sub-apps on the FastAPI instance."""
    normalized_prefix = _normalize_prefix(mount_prefix)
    for spec in _mounted_specs():
        effective_spec = _apply_mount_prefix(spec, normalized_prefix)
        mcp_app = _build_mcp_app(effective_spec)

        if effective_spec.transport_path == "/":
            app.add_route(
                effective_spec.mount_path,
                _ASGIPathAdapter(mcp_app, target_path="/"),
                methods=list(effective_spec.transport_methods),
            )

        app.mount(effective_spec.mount_path, mcp_app)
        logger.info(
            "Mounted MCP server '%s' at %s (transport: %s)",
            effective_spec.name,
            effective_spec.mount_path,
            effective_spec.transport_path,
        )

    for custom_spec in _custom_mcp_app_specs.values():
        custom_mount_path = (
            f"{normalized_prefix}{custom_spec.mount_path}"
            if normalized_prefix
            else custom_spec.mount_path
        )
        custom_app = custom_spec.build_app(custom_mount_path)
        app.mount(custom_mount_path, custom_app)
        logger.info(
            "Mounted custom MCP server '%s' at %s (transport: %s)",
            custom_spec.name,
            custom_mount_path,
            custom_spec.transport_path,
        )

    if settings.EXTERNAL_KNOWLEDGE_MCP_ENABLED:
        external_mount_path = (
            f"{normalized_prefix}{EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH}"
            if normalized_prefix
            else EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH
        )
        external_app = _build_external_knowledge_mcp_app(external_mount_path)
        app.mount(external_mount_path, external_app)
        logger.info(
            "Mounted MCP server 'knowledge_external' at %s (transport: %s)",
            external_mount_path,
            EXTERNAL_KNOWLEDGE_MCP_TRANSPORT_PATH,
        )


def get_mcp_knowledge_config(backend_url: str, auth_token: str) -> Dict[str, Any]:
    """Get knowledge MCP server configuration for Skill injection.

    Args:
        backend_url: Backend URL (e.g., "http://localhost:8000")
        auth_token: Authentication token for MCP server (uses placeholder for Skill)

    Returns:
        MCP server configuration dictionary
    """
    return _build_streamable_http_config(
        name="wegent-knowledge",
        url=f"{backend_url}{KNOWLEDGE_MCP_MOUNT_PATH}{KNOWLEDGE_MCP_TRANSPORT_PATH}",
        auth_token=auth_token,
        timeout=300,  # 5 minutes for document operations
    )


def _normalize_prefix(prefix: str) -> str:
    if not prefix:
        return ""

    if not prefix.startswith("/"):
        prefix = f"/{prefix}"

    return prefix.rstrip("/")


def _apply_mount_prefix(spec: McpAppSpec, prefix: str) -> McpAppSpec:
    return replace(spec, mount_path=f"{prefix}{spec.mount_path}")


def _build_streamable_http_config(
    name: str, url: str, auth_token: str, timeout: int
) -> Dict[str, Any]:
    return {
        name: {
            "type": "streamable-http",
            "url": url,
            "headers": {
                "Authorization": f"Bearer {auth_token}",
            },
            "timeout": timeout,
        }
    }
