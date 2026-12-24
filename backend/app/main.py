# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

# Redis instrumentation must be set up BEFORE importing redis module
from shared.telemetry.config import get_otel_config as _get_otel_config_early

if _get_otel_config_early("wegent-backend").enabled:
    try:
        from opentelemetry.instrumentation.redis import RedisInstrumentor

        RedisInstrumentor().instrument()
    except Exception:
        pass

import asyncio
import json
import logging
import time
import uuid
from collections.abc import AsyncIterable, AsyncIterator
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from starlette.datastructures import QueryParams
from starlette.types import Message

import app.models  # noqa: F401  # Register SQLAlchemy mappings
from app.api.api import api_router
from app.api.endpoints.health import probe_router
from app.core.cache import cache_manager
from app.core.config import settings
from app.core.exceptions import (
    CustomHTTPException,
    RequestValidationError,
    http_exception_handler,
    python_exception_handler,
    validation_exception_handler,
)
from app.core.logging import setup_logging
from app.db.pool_observability import log_registered_pool_configurations
from app.db.session import engine
from app.services.auth.internal_service_token import (
    require_internal_service_token_configured,
)
from shared.telemetry.context.large_data import log_json_body

if TYPE_CHECKING:
    from opentelemetry.trace import Span


FORWARDED_LOG_HEADER_NAMES = (
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-forwarded-prefix",
    "x-real-ip",
    "forwarded",
)
MAX_LOGGED_HEADER_VALUE_LENGTH = 512
HIGH_FREQUENCY_HTTP_PATHS = {
    "/api/internal/callback",
    "/api/internal/callback/batch",
}
SENSITIVE_QUERY_PARAM_NAMES = {"access_token", "api_key", "signature", "token"}
SENSITIVE_HTTP_BODY_PATHS = {
    f"{settings.API_PREFIX}/external/oauth/revoke",
    f"{settings.API_PREFIX}/external/oauth/token",
}

# Initialize logging at module level for use in lifespan
setup_logging()
log_registered_pool_configurations()
_logger = logging.getLogger(__name__)


def _truncate_logged_header_value(value: str) -> str:
    if len(value) <= MAX_LOGGED_HEADER_VALUE_LENGTH:
        return value
    return f"{value[:MAX_LOGGED_HEADER_VALUE_LENGTH]}... [truncated]"


def _format_forwarded_headers_for_log(headers) -> str:
    forwarded_headers = []
    for header_name in FORWARDED_LOG_HEADER_NAMES:
        header_value = headers.get(header_name)
        if header_value:
            forwarded_headers.append(
                f"{header_name}={_truncate_logged_header_value(header_value)}"
            )

    if not forwarded_headers:
        return ""

    return f" headers={{{', '.join(forwarded_headers)}}}"


def _format_query_params_for_log(query_params: QueryParams) -> str:
    return str(
        QueryParams(
            [
                (
                    name,
                    (
                        "[REDACTED]"
                        if name.lower() in SENSITIVE_QUERY_PARAM_NAMES
                        else value
                    ),
                )
                for name, value in query_params.multi_items()
            ]
        )
    )


def _request_context_fields(request_body: str) -> tuple[object, object, object]:
    """Extract trace context only from JSON object request bodies."""

    try:
        body_json = json.loads(request_body)
    except (json.JSONDecodeError, TypeError):
        return None, None, None
    if not isinstance(body_json, dict):
        return None, None, None
    return (
        body_json.get("task_id"),
        body_json.get("subtask_id"),
        body_json.get("user_id"),
    )


def _should_capture_http_body(path: str) -> bool:
    path = path.rstrip("/")
    if path in SENSITIVE_HTTP_BODY_PATHS:
        return False
    if path.startswith(f"{settings.API_PREFIX}/connector-apps/") and path.endswith(
        "/oauth/sessions"
    ):
        return False
    return not (
        path.startswith(f"{settings.API_PREFIX}/sites/")
        and "/environment-variables" in path
    )


async def _capture_response_body(
    chunks: AsyncIterable[bytes | memoryview | Message], span: "Span", limit: int
) -> AsyncIterator[bytes | memoryview | Message]:
    """Observe a bounded prefix while forwarding each original chunk immediately."""
    preview = bytearray()
    total = 0
    async for chunk in chunks:
        if isinstance(chunk, dict):
            # Starlette can pass through an ASGI http.response.pathsend message.
            yield chunk
            continue
        total += len(chunk)
        if len(preview) < limit:
            preview.extend(chunk[: limit - len(preview)])
        yield chunk

    if total:
        body = preview.decode("utf-8", errors="replace")
        if total > limit:
            body += f"... [truncated, total size: {total} bytes]"
        try:
            span.set_attribute("http.response.body", body)
        except Exception:
            logging.getLogger(__name__).debug(
                "Failed to record response body", exc_info=True
            )


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Keep the cache available through startup, channel draining and shutdown.

    await cache_manager.start()
    try:
        async with (_application_lifespan(app),):
            yield
    finally:
        await cache_manager.aclose()


@asynccontextmanager
async def _application_lifespan(app: FastAPI):
    """
    Lifespan context manager for FastAPI application.
    Handles startup and shutdown events.
    """
    # Re-apply logging configuration after uvicorn's default config
    # uvicorn applies its LOGGING_CONFIG which overrides our setup_logging()
    setup_logging()

    logger = _logger

    # ==================== STARTUP ====================
    require_internal_service_token_configured()
    if settings.SERVICE_EXTENSION:
        from app.services.readers.users import initialize_user_reader

        await asyncio.to_thread(initialize_user_reader)

    from app.core.events import TaskCompletedEvent, init_event_bus

    event_bus = init_event_bus()
    from app.services.knowledge.code_wiki.task_completion import conclude_code_wiki_run

    event_bus.subscribe(TaskCompletedEvent, conclude_code_wiki_run)
    logger.info("✓ Code wiki run completion handler registered")

    logger.info("=" * 60)
    logger.info("Application startup completed successfully!")
    logger.info("=" * 60)

    # ==================== YIELD (app is running) ====================
    # Mounted ASGI applications do not receive parent lifespan events, so the
    # backend lifespan explicitly owns every mounted MCP session manager.
    from app.core.scheduler import start_scheduler, stop_scheduler
    from app.mcp_server.server import mcp_session_managers_lifespan

    async with mcp_session_managers_lifespan():
        scheduler = start_scheduler() if settings.SCHEDULED_TASKS_ENABLED else None
        try:
            yield
        finally:
            if scheduler is not None:
                stop_scheduler()

        # ==================== SHUTDOWN ====================
        logger.info("=" * 60)
        logger.info("Graceful shutdown initiated...")
        logger.info("=" * 60)

        # Step 8: Shutdown OpenTelemetry
        from shared.telemetry.config import get_otel_config
        from shared.telemetry.core import is_telemetry_enabled, shutdown_telemetry

        if get_otel_config().enabled and is_telemetry_enabled():
            shutdown_telemetry()
            logger.info("✓ OpenTelemetry shutdown completed")


def create_app():
    # Toggle API docs/OpenAPI via environment (settings.ENABLE_API_DOCS, default True)
    enable_docs = settings.ENABLE_API_DOCS
    openapi_url = f"{settings.API_PREFIX}/openapi.json" if enable_docs else None
    docs_url = f"{settings.API_PREFIX}/docs" if enable_docs else None
    redoc_url = f"{settings.API_PREFIX}/redoc" if enable_docs else None

    app = FastAPI(
        title=settings.PROJECT_NAME,
        description="Task Management Backend System API",
        version=settings.VERSION,
        openapi_url=openapi_url,
        docs_url=docs_url,
        redoc_url=redoc_url,
        lifespan=lifespan,
    )

    # Keep frequent probes ahead of business routes. With an empty API prefix,
    # the existing database-aware /health route must retain precedence.
    if settings.API_PREFIX:
        app.include_router(probe_router)

    logger = _logger

    # Initialize OpenTelemetry if enabled (configuration from shared/telemetry/config.py)
    from shared.telemetry.config import get_otel_config

    otel_config = get_otel_config("wegent-backend")
    if otel_config.enabled:
        try:
            from shared.telemetry.core import init_telemetry

            init_telemetry(
                service_name=otel_config.service_name,
                enabled=otel_config.enabled,
                otlp_endpoint=otel_config.otlp_endpoint,
                sampler_ratio=otel_config.sampler_ratio,
                service_version=settings.VERSION,
                deployment_environment=settings.ENVIRONMENT,
                metrics_enabled=otel_config.metrics_enabled,
                capture_request_headers=otel_config.capture_request_headers,
                capture_request_body=otel_config.capture_request_body,
                capture_response_headers=otel_config.capture_response_headers,
                capture_response_body=otel_config.capture_response_body,
                max_body_size=otel_config.max_body_size,
            )
            logger.info("OpenTelemetry initialized successfully")

            # Apply instrumentation with SQLAlchemy support
            from shared.telemetry.instrumentation import (
                setup_opentelemetry_instrumentation,
            )

            setup_opentelemetry_instrumentation(
                app=app,
                logger=logger,
                sqlalchemy_engine=engine,
            )
        except Exception as e:
            logger.warning(f"Failed to initialize OpenTelemetry: {e}")
    else:
        logger.debug("OpenTelemetry is disabled")

    @app.middleware("http")
    async def attach_database_request_path(request: Request, call_next):
        from app.db.pool_observability import reset_request_path, set_request_path

        token = set_request_path(request.url.path)
        try:
            return await call_next(request)
        finally:
            reset_request_path(token)

    @app.middleware("http")
    async def log_requests(request: Request, call_next):
        # Skip logging for health check/probe requests (root path)
        if request.url.path == "/":
            return await call_next(request)

        # Reuse X-Request-ID from upstream if present, otherwise generate new one
        request_id = request.headers.get("X-Request-ID") or str(uuid.uuid4())[:8]
        request.state.request_id = request_id

        start_time = time.time()

        # Extract username from Authorization header
        from app.core.security import get_username_from_request

        username = get_username_from_request(request)

        client_ip = request.client.host if request.client else "Unknown"
        forwarded_headers_log = _format_forwarded_headers_for_log(request.headers)

        # Always set request context for logging (works even without OTEL)
        from shared.telemetry.context import (
            set_request_context,
            set_task_context,
            set_user_context,
        )

        set_request_context(request_id)
        if username:
            set_user_context(user_name=username)

        # Capture request body if OTEL is enabled and body capture is configured
        request_body = None
        if (
            otel_config.enabled
            and otel_config.capture_request_body
            and request.method in ("POST", "PUT", "PATCH")
            and _should_capture_http_body(request.url.path)
        ):
            try:
                # Read the body
                body_bytes = await request.body()
                if body_bytes:
                    # Limit body size to avoid huge spans
                    max_body_size = otel_config.max_body_size
                    if len(body_bytes) <= max_body_size:
                        request_body = body_bytes.decode("utf-8", errors="replace")
                    else:
                        request_body = (
                            body_bytes[:max_body_size].decode("utf-8", errors="replace")
                            + f"... [truncated, total size: {len(body_bytes)} bytes]"
                        )
            except Exception as e:
                logger.debug(f"Failed to capture request body: {e}")

        # Add OpenTelemetry span attributes if enabled
        if otel_config.enabled:
            from opentelemetry import trace

            from shared.telemetry.core import is_telemetry_enabled

            if is_telemetry_enabled():
                # Extract task_id and subtask_id from request body for tracing
                if request_body:
                    task_id, subtask_id, user_id = _request_context_fields(request_body)
                    if task_id is not None or subtask_id is not None:
                        set_task_context(task_id=task_id, subtask_id=subtask_id)
                    if user_id is not None:
                        set_user_context(user_id=str(user_id))

                # Add request body to current span
                if request_body:
                    current_span = trace.get_current_span()
                    if current_span and current_span.is_recording():
                        log_json_body("http.request.body", request_body)

        # Pre-request logging with request ID
        request_log_message = (
            f"request : {request.method} {request.url.path} "
            f"{_format_query_params_for_log(request.query_params)} "
            f"{request_id} {client_ip} [{username}]{forwarded_headers_log}"
        )
        high_frequency_request = request.url.path in HIGH_FREQUENCY_HTTP_PATHS
        if high_frequency_request:
            logger.debug(request_log_message)
        else:
            logger.info(request_log_message)

        # Process request
        response = await call_next(request)
        process_time = (time.time() - start_time) * 1000

        # Capture response headers and body if OTEL is enabled
        if otel_config.enabled:
            from opentelemetry import trace

            from shared.telemetry.core import is_telemetry_enabled

            if is_telemetry_enabled():
                current_span = trace.get_current_span()
                if current_span and current_span.is_recording():
                    # Capture response headers
                    if otel_config.capture_response_headers:
                        for header_name, header_value in response.headers.items():
                            # Skip sensitive headers
                            if header_name.lower() in (
                                "authorization",
                                "cookie",
                                "set-cookie",
                            ):
                                header_value = "[REDACTED]"
                            current_span.set_attribute(
                                f"http.response.header.{header_name}", header_value
                            )

                    # call_next wraps even ordinary responses in a stream. Preserve
                    # the original headers, backpressure and disconnect handling.
                    if (
                        otel_config.capture_response_body
                        and _should_capture_http_body(request.url.path)
                        and not response.headers.get("content-type", "")
                        .lower()
                        .startswith("text/event-stream")
                    ):
                        response.body_iterator = _capture_response_body(
                            response.body_iterator,
                            current_span,
                            otel_config.max_body_size,
                        )

        # Post-request logging with request ID
        response_log_message = (
            f"response: {request.method} {request.url.path} "
            f"{_format_query_params_for_log(request.query_params)} "
            f"{request_id} {client_ip} [{username}]{forwarded_headers_log} "
            f"{response.status_code} {process_time:.2f}ms"
        )
        if high_frequency_request and response.status_code < 400:
            logger.debug(response_log_message)
        else:
            logger.info(response_log_message)

        if response.status_code == 429:
            from shared.telemetry.metrics import record_http_429_response

            record_http_429_response()

        # Add request ID to response headers for client-side tracking
        response.headers["X-Request-ID"] = request_id

        return response

    # Setup CORS
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Disposition", "X-Request-ID"],
    )

    # Register exception handlers
    app.add_exception_handler(CustomHTTPException, http_exception_handler)
    app.add_exception_handler(RequestValidationError, validation_exception_handler)
    app.add_exception_handler(Exception, python_exception_handler)

    # Register rate limiter exception handler and state
    from app.core.rate_limit import get_limiter, is_rate_limit_enabled

    if is_rate_limit_enabled():
        from slowapi import _rate_limit_exceeded_handler
        from slowapi.errors import RateLimitExceeded

        limiter = get_limiter()
        app.state.limiter = limiter
        app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
        logger.info("Rate limiting enabled for API endpoints")

    # Rust streams image generation directly from this token-protected
    # private upstream, outside the public API and Legacy forwarding path.
    app.include_router(api_router, prefix=settings.API_PREFIX)
    if not settings.API_PREFIX:
        app.include_router(probe_router)

    if settings.LEGACY_BACKEND_URL:
        from app.core.legacy_backend import install_legacy_backend

        install_legacy_backend(
            app,
            settings.LEGACY_BACKEND_URL,
            settings.API_PREFIX,
            # A local /{knowledge_base_id} would otherwise capture this slug.
            prefer_paths={"/knowledge-bases/organization-namespace"},
        )

    # Mount MCP Server endpoints
    # These provide system-level tools (silent_exit) and knowledge base tools
    try:
        from app.mcp_server.server import register_mcp_apps

        register_mcp_apps(app)
        if settings.API_PREFIX:
            register_mcp_apps(app, settings.API_PREFIX)
    except Exception:
        logger.exception("Failed to mount MCP servers")
        # In production, fail fast to surface configuration problems early
        if settings.ENVIRONMENT.lower() == "production":
            raise

    return app


# Create FastAPI app
_fastapi_app = create_app()

app = _fastapi_app
