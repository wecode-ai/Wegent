# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""FastAPI application entry point for knowledge_runtime service."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from redis.asyncio import BlockingConnectionPool, Redis

from knowledge_engine.embedding.errors import EmbeddingDimensionMismatchError
from knowledge_engine.storage.errors import MilvusRowTooLargeError
from knowledge_runtime.api.router import router
from knowledge_runtime.config import get_settings
from knowledge_runtime.core.logging import setup_logging
from knowledge_runtime.middleware.auth import require_internal_service_token_configured
from shared.knowledge_cleanup import EXTERNAL_CLEANUP_ERROR, ExternalEngineCleanupError
from shared.models import RemoteRagError

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan handler for startup and shutdown events."""
    settings = get_settings()

    # Initialize logging configuration
    setup_logging(
        log_file_enabled=settings.log_file_enabled,
        log_dir=settings.log_dir,
        log_level=settings.log_level,
    )
    require_internal_service_token_configured()

    # Initialize database connection for config resolution
    if settings.database_url:
        from shared.db.sync_session import init_db

        init_db(settings.database_url)
        logger.info("Database initialized for config resolution")
    else:
        logger.warning("DATABASE_URL not configured - config resolution will not work")

    logger.info(
        f"knowledge_runtime starting on {settings.host}:{settings.port}",
    )
    async with Redis.from_pool(
        BlockingConnectionPool.from_url(
            settings.redis_url,
            max_connections=64,
            timeout=2,
            socket_connect_timeout=2,
            socket_timeout=5,
        )
    ) as redis:
        app.state.index_redis = redis
        yield
    logger.info("knowledge_runtime shutting down")


app = FastAPI(
    title="Wegent Knowledge Runtime",
    description="HTTP service for RAG operations, called by Backend",
    version="1.0.0",
    lifespan=lifespan,
)


@app.exception_handler(EmbeddingDimensionMismatchError)
async def embedding_dimension_mismatch_handler(
    request: Request,
    exc: EmbeddingDimensionMismatchError,
) -> JSONResponse:
    """Return a stable error for deterministic embedding dimension mismatches."""
    logger.error(
        "Embedding dimension mismatch for %s: model=%s expected=%s actual=%s",
        request.url.path,
        exc.model,
        exc.expected,
        exc.actual,
    )
    error_response = RemoteRagError(
        code=exc.code,
        message=str(exc),
        retryable=exc.retryable,
        details=exc.details,
    )
    return JSONResponse(
        status_code=422,
        content=error_response.model_dump(mode="json"),
    )


@app.exception_handler(ExternalEngineCleanupError)
async def external_cleanup_error_handler(
    request: Request, exc: ExternalEngineCleanupError
) -> JSONResponse:
    """Keep external cleanup failure distinct from Runtime and authorization errors."""
    return JSONResponse(
        status_code=502,
        content=RemoteRagError(
            code=EXTERNAL_CLEANUP_ERROR,
            message=str(exc),
            retryable=True,
            details=exc.details,
        ).model_dump(mode="json"),
    )


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Global exception handler that returns RemoteRagError format."""
    # Log the actual exception with full traceback for diagnostics
    logger.exception(f"Unhandled exception for {request.url}: {exc}")

    # Preserve retryability from exceptions that have this attribute (e.g., ContentFetchError)
    # Fall back to checking for connection/timeout errors
    retryable = getattr(exc, "retryable", None)
    if retryable is None:
        retryable = isinstance(exc, (ConnectionError, TimeoutError))

    error_response = RemoteRagError(
        code="internal_error",
        message="internal server error",
        retryable=retryable,
        details={"exception_type": type(exc).__name__},
    )

    return JSONResponse(
        status_code=500,
        content=error_response.model_dump(mode="json"),
    )


@app.exception_handler(ValueError)
async def value_error_handler(request: Request, exc: ValueError) -> JSONResponse:
    """Handle ValueError as a bad request with RemoteRagError format."""
    logger.warning(f"ValueError for {request.url}: {exc}")

    error_response = RemoteRagError(
        code=exc.code if isinstance(exc, MilvusRowTooLargeError) else "invalid_request",
        message=str(exc),
        retryable=False,
        details=exc.details if isinstance(exc, MilvusRowTooLargeError) else None,
    )

    return JSONResponse(
        status_code=400,
        content=error_response.model_dump(mode="json"),
    )


app.include_router(router)


def run() -> None:
    """Run the FastAPI application using uvicorn."""
    import uvicorn

    settings = get_settings()
    uvicorn.run(
        "knowledge_runtime.main:app",
        host=settings.host,
        port=settings.port,
        reload=False,
    )


if __name__ == "__main__":
    run()
