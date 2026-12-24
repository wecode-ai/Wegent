# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Service discovery and liveness probes for the hybrid gateway."""

from fastapi import APIRouter

from app.core.config import settings

probe_router = APIRouter()


@probe_router.get("/")
async def root() -> dict[str, str]:
    """Return API information without accessing external services."""
    return {
        "name": settings.PROJECT_NAME,
        "version": settings.VERSION,
        "api_prefix": settings.API_PREFIX,
        "docs_url": f"{settings.API_PREFIX}/docs",
        "socketio_path": "/socket.io",
    }


@probe_router.get("/health")
async def health(socketio: bool = False) -> dict[str, str]:
    """Rust owns Socket.IO ACK readiness and still probes this service with ?socketio=true."""
    return {"status": "healthy"}
