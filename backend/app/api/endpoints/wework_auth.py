# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import time
import uuid

from fastapi import APIRouter, Depends, HTTPException, status

from app.core import security
from app.core.cache import cache_manager
from app.core.config import settings
from app.core.security import create_access_token
from app.core.session_token import WEWORK_ACCESS_TOKEN_USE, WEWORK_REFRESH_TOKEN_USE
from app.models.user import User
from app.schemas.user import (
    WeworkAuthSessionActionResponse,
)

router = APIRouter()

SESSION_TTL_SECONDS = 5 * 60
POLL_INTERVAL_SECONDS = 2
SESSION_KEY_PREFIX = "wework_auth_session:"
LEGACY_ACCESS_AUTH_MODE = "legacy_access"
DEVICE_BOUND_REFRESH_AUTH_MODE = "device_bound_refresh"


def _session_key(session_id: str) -> str:
    return f"{SESSION_KEY_PREFIX}{session_id}"


def _validate_session_id(session_id: str) -> None:
    try:
        uuid.UUID(session_id, version=4)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid session_id format",
        ) from exc


async def _read_session(session_id: str) -> dict:
    _validate_session_id(session_id)
    session_data = await cache_manager.get(_session_key(session_id))
    if not session_data:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Authorization session expired or not found",
        )
    if not isinstance(session_data, dict):
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Authorization session is invalid",
        )
    return session_data


async def _write_session(session_id: str, session_data: dict) -> None:
    await cache_manager.set(
        _session_key(session_id),
        session_data,
        expire=SESSION_TTL_SECONDS,
    )
