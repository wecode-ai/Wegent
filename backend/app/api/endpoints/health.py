# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
During graceful shutdown:
- /health returns 200 (app is still alive)
- /ready returns 503 (stop sending new traffic)
- /shutdown/initiate (POST) triggers graceful shutdown manually
- /shutdown/reset (POST) resets shutdown state to restore 200
"""

from fastapi import APIRouter, Depends, Response
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.config import settings
from app.core.shutdown import shutdown_manager
from app.core.socketio import socketio_ack_ready

router = APIRouter()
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
    """Keep liveness independent of the optional hybrid ACK readiness check."""
    if socketio and not settings.LEGACY_API_ONLY and not socketio_ack_ready():
        from fastapi import HTTPException

        raise HTTPException(status_code=503, detail="socketio_ack_unavailable")
    return {"status": "healthy"}


def health_check(db: Session = Depends(get_db)):
    """
    This endpoint checks if the application is alive and responding.
    It should return 200 even during graceful shutdown (app is still alive,
    just not accepting new traffic).
    Returns:
        dict: Health status with details
    """
    try:
        # Check database connection by querying users table
        db.execute(text("SELECT COUNT(*) FROM users")).scalar()

        return {
            "status": "healthy",
            "shutting_down": shutdown_manager.is_shutting_down,
        }
    except Exception as e:
        return {"status": "unhealthy", "database": "error", "error": str(e)}


async def initiate_shutdown():
    """
    Manually initiate graceful shutdown.

    to trigger graceful shutdown before the pod is terminated.

    After calling this endpoint:
    - /ready will return 503 (stop receiving new traffic)
    - /health will still return 200 (app is alive)
    - Active streaming requests will be allowed to complete

    Returns:
        dict: Shutdown initiation status
    """
    if shutdown_manager.is_shutting_down:
        return {
            "status": "already_shutting_down",
            "message": "Shutdown was already initiated",
            "active_streams": shutdown_manager.get_active_stream_count(),
            "shutdown_duration": shutdown_manager.shutdown_duration,
        }

    await shutdown_manager.initiate_shutdown()

    return {
        "status": "shutdown_initiated",
        "message": "Graceful shutdown initiated. /ready will now return 503.",
        "active_streams": shutdown_manager.get_active_stream_count(),
    }


def shutdown_status(response: Response):
    """
    Report whether this instance can accept traffic.

    Returns:
        dict: Current shutdown state information
    """
    if shutdown_manager.is_shutting_down:
        response.status_code = 503
        return {
            "status": "shutting_down",
            "message": "Service is shutting down, not accepting new traffic",
        }
    if not settings.LEGACY_API_ONLY and not socketio_ack_ready():
        response.status_code = 503
        return {"status": "socketio_ack_unavailable", "is_shutting_down": False}
    return {"is_shutting_down": False}
