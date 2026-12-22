# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Wegent Backend MCP Server.

This module provides MCP servers for Wegent Backend with these endpoints:
- /mcp/system - System-level tools (silent_exit) automatically injected into all tasks
- /mcp/cards/sse - Public CardBlock creation tools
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
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.types import ASGIApp, Receive, Scope, Send

from app.api.router import is_python_fallback
from app.core.config import settings
from app.mcp_server.auth import (
    MCPAuthInfo,
    TaskTokenInfo,
    authenticate_mcp_token,
    extract_token_from_header,
    verify_task_token,
)
from app.mcp_server.connectors_app import (
    ConnectorMcpApp,
    build_connector_mcp_server,
    connector_mcp_token_info,
)
from app.mcp_server.context import (
    MCPRequestContext,
    reset_mcp_context,
    set_mcp_context,
)

logger = logging.getLogger(__name__)

MCP_TRANSPORT_METHODS = ["GET", "POST", "DELETE", "OPTIONS"]
SYSTEM_MCP_MOUNT_PATH = "/mcp/system"
SYSTEM_MCP_TRANSPORT_PATH = "/"
KNOWLEDGE_MCP_MOUNT_PATH = "/mcp/knowledge"
KNOWLEDGE_MCP_TRANSPORT_PATH = "/sse"
EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH = "/mcp/knowledge-external"
EXTERNAL_KNOWLEDGE_MCP_TRANSPORT_PATH = "/sse"
EXTERNAL_KNOWLEDGE_PUBLIC_PATHS = frozenset({"", "/", "/health"})
INTERACTIVE_FORM_MCP_MOUNT_PATH = "/mcp/interactive-form-question"
INTERACTIVE_FORM_MCP_TRANSPORT_PATH = "/sse"
PROMPT_OPTIMIZATION_MCP_MOUNT_PATH = "/mcp/prompt-optimization"
PROMPT_OPTIMIZATION_MCP_TRANSPORT_PATH = "/sse"
SUBSCRIPTION_MCP_MOUNT_PATH = "/mcp/subscription"
SUBSCRIPTION_MCP_TRANSPORT_PATH = "/sse"
IMAGE_MCP_MOUNT_PATH = "/mcp/image"
IMAGE_MCP_TRANSPORT_PATH = "/sse"
CARDS_MCP_MOUNT_PATH = "/mcp/cards"
CARDS_MCP_TRANSPORT_PATH = "/sse"
VIDEO_MCP_MOUNT_PATH = "/mcp/video"
VIDEO_MCP_TRANSPORT_PATH = "/sse"
WEWORK_SPACE_MCP_MOUNT_PATH = "/mcp/wework-space"
WEWORK_SPACE_MCP_TRANSPORT_PATH = "/sse"
CONNECTORS_MCP_MOUNT_PATH = "/mcp/connectors"
CONNECTORS_MCP_TRANSPORT_PATH = "/sse"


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
    # The public `/api`-prefixed transport is Rust-owned; only the internal
    # unprefixed alias the executors already point at stays mounted here.
    rust_owned_public_path: bool = False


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


# ============== System MCP Server ==============
# Provides system-level tools like silent_exit
# Automatically injected into all subscription tasks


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


connectors_mcp_app = ConnectorMcpApp(
    build_connector_mcp_server(), _build_transport_security_settings()
)


system_mcp_server = FastMCP(
    "wegent-system-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)

# Store for system MCP request context (using ContextVar for thread-safe concurrent request handling)
_system_request_token_info: contextvars.ContextVar[Optional[TaskTokenInfo]] = (
    contextvars.ContextVar("_system_request_token_info", default=None)
)


def _get_system_token_info_from_context() -> Optional[TaskTokenInfo]:
    """Get token info from system MCP request context."""
    return _system_request_token_info.get()


@system_mcp_server.tool()
def silent_exit(reason: str = "") -> str:
    """Call this tool when execution result doesn't require user attention.

    For example: regular status checks with no anomalies, routine data collection
    with expected results, or monitoring tasks where everything is normal.
    This will end the execution immediately and hide it from the timeline by default.

    Args:
        reason: Optional reason for silent exit (for logging only, not shown to user)

    Returns:
        JSON string with silent exit marker
    """
    from app.mcp_server.tools.silent_exit import silent_exit as impl_silent_exit

    # Get token info from request context to update subtask in database
    token_info = _get_system_token_info_from_context()
    logger.info(
        f"[MCP:System] silent_exit called with reason: {reason}, "
        f"token_info: {token_info.subtask_id if token_info else None}"
    )
    return impl_silent_exit(reason=reason, token_info=token_info)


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


# ============== interactive_form_question MCP Server ==============
# Provides interactive user input collection tool
# Available via Skill configuration
# Uses decorator-based auto-registration from @mcp_tool decorated endpoints

interactive_form_question_mcp_server = FastMCP(
    "wegent-interactive-form-question-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)

# Store for interactive_form_question MCP request context (used by McpAppSpec)
_interactive_form_question_request_token_info: contextvars.ContextVar[
    Optional[TaskTokenInfo]
] = contextvars.ContextVar(
    "_interactive_form_question_request_token_info", default=None
)

# Flag to track if tools have been registered
_interactive_form_question_tools_registered = False


def _get_interactive_form_question_token_info_from_context() -> Optional[TaskTokenInfo]:
    """Get token info from interactive_form_question MCP request context."""
    return _interactive_form_question_request_token_info.get()


def _register_interactive_form_question_tools() -> None:
    """Register interactive_form_question tools from @mcp_tool decorated endpoints.

    This function imports the interactive_form_question tools module to trigger decorator
    registration, then registers all collected tools to the interactive_form_question MCP server.
    """
    global _interactive_form_question_tools_registered
    if _interactive_form_question_tools_registered:
        return

    # Import MCP tools module to trigger @mcp_tool decorator registration
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import (  # noqa: F401 side-effect: triggers @mcp_tool registration
        interactive_form_question,
    )

    # Register all collected tools to the interactive_form_question server
    count = register_tools_to_server(
        interactive_form_question_mcp_server, "interactive_form_question"
    )
    logger.info(
        f"[MCP:InteractiveForm] Registered {count} tools from decorated endpoints"
    )

    _interactive_form_question_tools_registered = True


def ensure_interactive_form_question_tools_registered() -> None:
    """Ensure interactive_form_question MCP tools are registered.

    This should be called during application startup to register
    all @mcp_tool decorated endpoints as MCP tools.
    """
    _register_interactive_form_question_tools()


# ============== Prompt Optimization MCP Server ==============
# Provides prompt optimization tools
# Available via Skill configuration
# Uses decorator-based auto-registration from @mcp_tool decorated endpoints

prompt_optimization_mcp_server = FastMCP(
    "wegent-prompt-optimization-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)

# Store for prompt_optimization MCP request context (used by McpAppSpec)
_prompt_optimization_request_token_info: contextvars.ContextVar[
    Optional[TaskTokenInfo]
] = contextvars.ContextVar("_prompt_optimization_request_token_info", default=None)

# Flag to track if tools have been registered
_prompt_optimization_tools_registered = False


def _get_prompt_optimization_token_info_from_context() -> Optional[TaskTokenInfo]:
    """Get token info from prompt_optimization MCP request context."""
    return _prompt_optimization_request_token_info.get()


def _register_prompt_optimization_tools() -> None:
    """Register prompt_optimization tools from @mcp_tool decorated endpoints.

    This function imports the prompt_optimization tools module to trigger decorator
    registration, then registers all collected tools to the prompt_optimization MCP server.
    """
    global _prompt_optimization_tools_registered
    if _prompt_optimization_tools_registered:
        return

    # Import MCP tools module to trigger @mcp_tool decorator registration
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import (  # noqa: F401 side-effect: triggers @mcp_tool registration
        prompt_optimization,
    )

    # Register all collected tools to the prompt_optimization server
    count = register_tools_to_server(
        prompt_optimization_mcp_server, "prompt_optimization"
    )
    logger.info(
        f"[MCP:PromptOptimization] Registered {count} tools from decorated endpoints"
    )

    _prompt_optimization_tools_registered = True


def ensure_prompt_optimization_tools_registered() -> None:
    """Ensure prompt_optimization MCP tools are registered.

    This should be called during application startup to register
    all @mcp_tool decorated endpoints as MCP tools.
    """
    _register_prompt_optimization_tools()


# ============== Subscription MCP Server ==============
# Provides subscription management tools (preview_subscription, create_subscription)
# Available via Skill configuration
# Uses decorator-based auto-registration from @mcp_tool decorated endpoints

subscription_mcp_server = FastMCP(
    "wegent-subscription-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)

# Store for subscription MCP request context (used by McpAppSpec)
_subscription_request_token_info: contextvars.ContextVar[Optional[TaskTokenInfo]] = (
    contextvars.ContextVar("_subscription_request_token_info", default=None)
)

# Flag to track if tools have been registered
_subscription_tools_registered = False


def _get_subscription_token_info_from_context() -> Optional[TaskTokenInfo]:
    """Get token info from subscription MCP request context."""
    return _subscription_request_token_info.get()


def _register_subscription_tools() -> None:
    """Register subscription tools from @mcp_tool decorated endpoints.

    This function imports the subscription tools module to trigger decorator
    registration, then registers all collected tools to the subscription MCP server.
    """
    global _subscription_tools_registered
    if _subscription_tools_registered:
        return

    # Import MCP tools module to trigger @mcp_tool decorator registration
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import (  # noqa: F401 side-effect: triggers @mcp_tool registration
        subscription,
    )

    # Register all collected tools to the subscription server
    count = register_tools_to_server(subscription_mcp_server, "subscription")
    logger.info(f"[MCP:Subscription] Registered {count} tools from decorated endpoints")

    _subscription_tools_registered = True


def ensure_subscription_tools_registered() -> None:
    """Ensure subscription MCP tools are registered.

    This should be called during application startup to register
    all @mcp_tool decorated endpoints as MCP tools.
    """
    _register_subscription_tools()


wework_space_mcp_server = FastMCP(
    "wegent-wework-space-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)
_wework_space_request_token_info: contextvars.ContextVar[Optional[TaskTokenInfo]] = (
    contextvars.ContextVar("_wework_space_request_token_info", default=None)
)
_wework_space_tools_registered = False


def ensure_wework_space_tools_registered() -> None:
    global _wework_space_tools_registered
    if _wework_space_tools_registered:
        return
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import wework_space  # noqa: F401
    from app.mcp_server.tools import wework_space_batch

    wework_space_batch.register()

    count = register_tools_to_server(wework_space_mcp_server, "wework_space")
    logger.info("[MCP:WeworkSpace] Registered %s tools", count)
    _wework_space_tools_registered = True


# ============== Generation MCP Servers ==============

image_mcp_server = FastMCP(
    "wegent-image-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)
video_mcp_server = FastMCP(
    "wegent-video-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)
cards_mcp_server = FastMCP(
    "wegent-cards-mcp",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/",
    transport_security=_build_transport_security_settings(),
)
_image_request_token_info: contextvars.ContextVar[Optional[TaskTokenInfo]] = (
    contextvars.ContextVar("_image_request_token_info", default=None)
)
_cards_request_token_info: contextvars.ContextVar[Optional[TaskTokenInfo]] = (
    contextvars.ContextVar("_cards_request_token_info", default=None)
)
_video_request_token_info: contextvars.ContextVar[Optional[TaskTokenInfo]] = (
    contextvars.ContextVar("_video_request_token_info", default=None)
)
_image_tools_registered = False
_cards_tools_registered = False
_video_tools_registered = False


def ensure_image_tools_registered() -> None:
    global _image_tools_registered
    if _image_tools_registered:
        return
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import image_generation  # noqa: F401

    count = register_tools_to_server(image_mcp_server, "image")
    logger.info("[MCP:Image] Registered %s tools", count)
    _image_tools_registered = True


def ensure_cards_tools_registered() -> None:
    global _cards_tools_registered
    if _cards_tools_registered:
        return
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import cards  # noqa: F401

    count = register_tools_to_server(cards_mcp_server, "cards")
    logger.info("[MCP:Cards] Registered %s tools", count)
    _cards_tools_registered = True


def ensure_video_tools_registered() -> None:
    global _video_tools_registered
    if _video_tools_registered:
        return
    from app.mcp_server.tool_registry import register_tools_to_server
    from app.mcp_server.tools import video_generation  # noqa: F401

    count = register_tools_to_server(video_mcp_server, "video")
    logger.info("[MCP:Video] Registered %s tools", count)
    _video_tools_registered = True


# ============== Starlette App Factory ==============

_SYSTEM_MCP_SPEC = McpAppSpec(
    name="system",
    service_name="wegent-system-mcp",
    mount_path=SYSTEM_MCP_MOUNT_PATH,
    transport_path=SYSTEM_MCP_TRANSPORT_PATH,
    server=system_mcp_server,
    token_context=_system_request_token_info,
    log_prefix="System",
    include_root_metadata=False,
)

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

_INTERACTIVE_FORM_MCP_SPEC = McpAppSpec(
    name="interactive_form_question",
    service_name="wegent-interactive-form-question-mcp",
    mount_path=INTERACTIVE_FORM_MCP_MOUNT_PATH,
    transport_path=INTERACTIVE_FORM_MCP_TRANSPORT_PATH,
    server=interactive_form_question_mcp_server,
    token_context=_interactive_form_question_request_token_info,
    log_prefix="InteractiveForm",
    include_root_metadata=True,
)

_PROMPT_OPTIMIZATION_MCP_SPEC = McpAppSpec(
    name="prompt_optimization",
    service_name="wegent-prompt-optimization-mcp",
    mount_path=PROMPT_OPTIMIZATION_MCP_MOUNT_PATH,
    transport_path=PROMPT_OPTIMIZATION_MCP_TRANSPORT_PATH,
    server=prompt_optimization_mcp_server,
    token_context=_prompt_optimization_request_token_info,
    log_prefix="PromptOptimization",
    include_root_metadata=True,
)

_SUBSCRIPTION_MCP_SPEC = McpAppSpec(
    name="subscription",
    service_name="wegent-subscription-mcp",
    mount_path=SUBSCRIPTION_MCP_MOUNT_PATH,
    transport_path=SUBSCRIPTION_MCP_TRANSPORT_PATH,
    server=subscription_mcp_server,
    token_context=_subscription_request_token_info,
    log_prefix="Subscription",
    include_root_metadata=True,
)

_IMAGE_MCP_SPEC = McpAppSpec(
    name="image",
    service_name="wegent-image-mcp",
    mount_path=IMAGE_MCP_MOUNT_PATH,
    transport_path=IMAGE_MCP_TRANSPORT_PATH,
    server=image_mcp_server,
    token_context=_image_request_token_info,
    log_prefix="Image",
)

_CARDS_MCP_SPEC = McpAppSpec(
    name="cards",
    service_name="wegent-cards-mcp",
    mount_path=CARDS_MCP_MOUNT_PATH,
    transport_path=CARDS_MCP_TRANSPORT_PATH,
    server=cards_mcp_server,
    token_context=_cards_request_token_info,
    log_prefix="Cards",
)

_VIDEO_MCP_SPEC = McpAppSpec(
    name="video",
    service_name="wegent-video-mcp",
    mount_path=VIDEO_MCP_MOUNT_PATH,
    transport_path=VIDEO_MCP_TRANSPORT_PATH,
    server=video_mcp_server,
    token_context=_video_request_token_info,
    log_prefix="Video",
)

_WEWORK_SPACE_MCP_SPEC = McpAppSpec(
    name="wework_space",
    service_name="wegent-wework-space-mcp",
    mount_path=WEWORK_SPACE_MCP_MOUNT_PATH,
    transport_path=WEWORK_SPACE_MCP_TRANSPORT_PATH,
    server=wework_space_mcp_server,
    token_context=_wework_space_request_token_info,
    log_prefix="WeworkSpace",
    allow_user_token=True,
)

_CONNECTORS_MCP_SPEC = McpAppSpec(
    name="connectors",
    service_name="wegent-connectors-mcp",
    mount_path=CONNECTORS_MCP_MOUNT_PATH,
    transport_path=CONNECTORS_MCP_TRANSPORT_PATH,
    server=connectors_mcp_app,
    token_context=connector_mcp_token_info,
    log_prefix="Connectors",
    # `GET`/`POST /api/mcp/connectors/sse` are Rust-owned
    # (`backend-rs/be-server/src/mcp/connectors.rs`). `BACKEND_INTERNAL_URL` still points
    # at this process and the executor configs use the unprefixed
    # `/mcp/connectors/sse`, so only that alias stays mounted here.
    rust_owned_public_path=True,
)

MCP_APP_SPECS = (
    _SYSTEM_MCP_SPEC,
    _KNOWLEDGE_MCP_SPEC,
    _INTERACTIVE_FORM_MCP_SPEC,
    _PROMPT_OPTIMIZATION_MCP_SPEC,
    _SUBSCRIPTION_MCP_SPEC,
    _IMAGE_MCP_SPEC,
    _CARDS_MCP_SPEC,
    _VIDEO_MCP_SPEC,
    _WEWORK_SPACE_MCP_SPEC,
    _CONNECTORS_MCP_SPEC,
)

MCP_CONTEXT_SERVER_NAMES = frozenset(
    {
        "knowledge",
        "interactive_form_question",
        "prompt_optimization",
        "subscription",
        "image",
        "cards",
        "video",
        "wework_space",
    }
)


def _mounted_specs() -> tuple[McpAppSpec, ...]:
    if is_python_fallback():
        return tuple(
            spec
            for spec in MCP_APP_SPECS
            if spec.mount_path == KNOWLEDGE_MCP_MOUNT_PATH
        )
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
    elif spec.name == "interactive_form_question":
        ensure_interactive_form_question_tools_registered()
    elif spec.name == "prompt_optimization":
        ensure_prompt_optimization_tools_registered()
    elif spec.name == "subscription":
        ensure_subscription_tools_registered()
    elif spec.name == "image":
        ensure_image_tools_registered()
    elif spec.name == "cards":
        ensure_cards_tools_registered()
    elif spec.name == "video":
        ensure_video_tools_registered()
    elif spec.name == "wework_space":
        ensure_wework_space_tools_registered()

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
            auth_info = authenticate_mcp_token(
                token, allow_user_token=spec.allow_user_token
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
                    token_info = verify_task_token(token)
                # Set MCPRequestContext for decorator-based tools
                if spec.name in MCP_CONTEXT_SERVER_NAMES:
                    automation_source = None
                    if spec.name == "wework_space":
                        device = request.headers.get("x-wework-automation-device")
                        task = request.headers.get("x-wework-automation-task")
                        if device is not None or task is not None:
                            # This transport-only declaration is never part
                            # of the public model tool arguments.
                            automation_source = {"device_id": device, "task_id": task}
                    mcp_ctx = MCPRequestContext(
                        token_info=auth_info,
                        tool_name="",  # Will be set by tool invocation
                        server_name=spec.name,
                        automation_source=automation_source,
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


def _create_system_mcp_app() -> Starlette:
    """Create Starlette app for system MCP server."""
    return _build_mcp_app(_SYSTEM_MCP_SPEC)


def _create_knowledge_mcp_app() -> Starlette:
    """Create Starlette app for knowledge MCP server."""
    return _build_mcp_app(_KNOWLEDGE_MCP_SPEC)


def register_mcp_apps(app: FastAPI, mount_prefix: str = "") -> None:
    """Register all MCP sub-apps on the FastAPI instance."""
    normalized_prefix = _normalize_prefix(mount_prefix)
    for spec in _mounted_specs():
        if normalized_prefix and spec.rust_owned_public_path:
            # The public transport is implemented by backend-rs, so mounting it
            # here would register the same API in two owners.
            continue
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


def get_mcp_system_config(backend_url: str, auth_token: str) -> Dict[str, Any]:
    """Get system MCP server configuration for task injection.

    Args:
        backend_url: Backend URL (e.g., "http://localhost:8000")
        auth_token: Authentication token for MCP server

    Returns:
        MCP server configuration dictionary
    """
    backend = urlsplit(backend_url.strip())
    base_path = backend.path.rstrip("/")
    api_prefix = _normalize_prefix(settings.API_PREFIX or "")
    # BACKEND_INTERNAL_URL may already include the configured API prefix.
    if api_prefix and not base_path.endswith(api_prefix):
        base_path = f"{base_path}{api_prefix}"
    mcp_url = backend._replace(path=f"{base_path}{SYSTEM_MCP_MOUNT_PATH}").geturl()
    return _build_streamable_http_config(
        name="wegent-system",
        url=mcp_url,
        auth_token=auth_token,
        timeout=60,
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


def get_mcp_interactive_form_question_config(
    backend_url: str, auth_token: str
) -> Dict[str, Any]:
    """Get interactive_form_question MCP server configuration for Skill injection.

    Args:
        backend_url: Backend URL (e.g., "http://localhost:8000")
        auth_token: Authentication token for MCP server (uses placeholder for Skill)

    Returns:
        MCP server configuration dictionary
    """
    return _build_streamable_http_config(
        name="wegent-interactive-form-question",
        url=f"{backend_url}{INTERACTIVE_FORM_MCP_MOUNT_PATH}{INTERACTIVE_FORM_MCP_TRANSPORT_PATH}",
        auth_token=auth_token,
        timeout=300,  # 5 minutes for user response
    )


def get_mcp_prompt_optimization_config(
    backend_url: str, auth_token: str
) -> Dict[str, Any]:
    """Get prompt_optimization MCP server configuration for Skill injection.

    Args:
        backend_url: Backend URL (e.g., "http://localhost:8000")
        auth_token: Authentication token for MCP server (uses placeholder for Skill)

    Returns:
        MCP server configuration dictionary
    """
    return _build_streamable_http_config(
        name="wegent-prompt-optimization",
        url=f"{backend_url}{PROMPT_OPTIMIZATION_MCP_MOUNT_PATH}{PROMPT_OPTIMIZATION_MCP_TRANSPORT_PATH}",
        auth_token=auth_token,
        timeout=300,  # 5 minutes for prompt optimization
    )


def _normalize_prefix(prefix: str) -> str:
    if not prefix:
        return ""

    if not prefix.startswith("/"):
        prefix = f"/{prefix}"

    return prefix.rstrip("/")


def _apply_mount_prefix(spec: McpAppSpec, prefix: str) -> McpAppSpec:
    effective_spec = replace(spec, mount_path=f"{prefix}{spec.mount_path}")
    # Restrict only the migrated API mount; unprefixed aliases remain Python-owned.
    if effective_spec.mount_path in {
        f"/api{SYSTEM_MCP_MOUNT_PATH}",
        f"/api{SUBSCRIPTION_MCP_MOUNT_PATH}",
        "/api/mcp/media-understanding",
    }:
        # Preserve HEAD, previously implicit with GET, and session cleanup.
        return replace(effective_spec, transport_methods=("HEAD", "DELETE", "OPTIONS"))
    if effective_spec.mount_path == "/api/mcp/interactive-form-question":
        return replace(
            effective_spec,
            transport_methods=(
                "GET",
                "DELETE",
                "OPTIONS",
            ),
        )
    return effective_spec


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


def get_mcp_subscription_config(backend_url: str, auth_token: str) -> Dict[str, Any]:
    """Get subscription MCP server configuration for Skill injection.

    Args:
        backend_url: Backend URL (e.g., "http://localhost:8000")
        auth_token: Authentication token for MCP server (uses placeholder for Skill)

    Returns:
        MCP server configuration dictionary
    """
    return _build_streamable_http_config(
        name="wegent-subscription",
        url=f"{backend_url}{SUBSCRIPTION_MCP_MOUNT_PATH}{SUBSCRIPTION_MCP_TRANSPORT_PATH}",
        auth_token=auth_token,
        timeout=60,
    )


def get_mcp_wework_space_config(backend_url: str, auth_token: str) -> Dict[str, Any]:
    """Build the authenticated project-space MCP configuration."""

    return _build_streamable_http_config(
        name="wegent-wework-space",
        url=(
            f"{backend_url}{WEWORK_SPACE_MCP_MOUNT_PATH}"
            f"{WEWORK_SPACE_MCP_TRANSPORT_PATH}"
        ),
        auth_token=auth_token,
        timeout=60,
    )


def get_mcp_connectors_config(backend_url: str, auth_token: str) -> Dict[str, Any]:
    """Build the authenticated connector-app MCP configuration."""

    return _build_streamable_http_config(
        name="wegent-connectors",
        url=(
            f"{backend_url}{CONNECTORS_MCP_MOUNT_PATH}"
            f"{CONNECTORS_MCP_TRANSPORT_PATH}"
        ),
        auth_token=auth_token,
        timeout=180,
    )
