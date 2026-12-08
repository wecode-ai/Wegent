# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Personal API key access to Wework Runtime conversations."""

import logging
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.auth_utils import verify_api_key
from app.core.security import get_api_key_from_header
from app.models.user import User
from app.schemas.wework_api import WeworkDevice, WeworkDeviceList
from app.services.device_service import device_service
from app.services.wework_api import models, native, service
from shared.telemetry.decorators import trace_async

router = APIRouter(prefix="/v1", tags=["wework-api"])
logger = logging.getLogger(__name__)


def current_api_user(
    request: Request,
    db: Session = Depends(get_db),
) -> User:
    started = time.perf_counter()
    conversation_request = request.url.path.startswith("/api/v1/conversations/")
    if conversation_request:
        logger.info("[WeworkAPI] Conversation authentication started")
    token = get_api_key_from_header(
        authorization=request.headers.get("Authorization", ""),
        x_api_key=request.headers.get("X-API-Key", ""),
        wegent_source="",
    )
    user = verify_api_key(db, token) if token else None
    if conversation_request:
        logger.info(
            "[WeworkAPI] Conversation authentication finished: elapsed_ms=%d accepted=%s",
            (time.perf_counter() - started) * 1000,
            user is not None,
        )
    if user is None:
        raise HTTPException(
            401,
            "A valid personal Wegent API key is required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


@router.get("/devices", response_model=WeworkDeviceList)
@trace_async("wework_api.devices", "wework.api")
async def list_devices(
    db: Session = Depends(get_db),
    user: User = Depends(current_api_user),
) -> WeworkDeviceList:
    devices = await device_service.get_all_devices(db, user.id)
    return WeworkDeviceList(data=[WeworkDevice(**device) for device in devices])


@router.get("/conversations")
async def list_conversations(
    limit: int = Query(20, ge=1, le=100),
    after: str | None = None,
    execution: Literal["wework"] = "wework",
    device_id: str | None = None,
    db: Session = Depends(get_db),
    user: User = Depends(current_api_user),
):
    if device_id is not None:
        await native.ensure_device_online(user.id, device_id)
    items = await native.conversations(db, user.id, device_id)
    if after:
        index = next(
            (index for index, item in enumerate(items) if item["id"] == after), None
        )
        if index is None:
            raise HTTPException(400, "Invalid conversation cursor")
        items = items[index + 1 :]
    page = [native.public_conversation(item) for item in items[:limit]]
    return {
        "object": "list",
        "data": page,
        "has_more": len(items) > limit,
        "first_id": page[0]["id"] if page else None,
        "last_id": page[-1]["id"] if page else None,
    }


@router.get("/conversations/{conversation_id}")
async def get_conversation(
    conversation_id: str,
    limit: int = Query(20, ge=1, le=200),
    before: str | None = None,
    db: Session = Depends(get_db),
    user: User = Depends(current_api_user),
):
    logger.info("[WeworkAPI] Conversation handler started")
    started = time.perf_counter()
    user_id = user.id
    logger.info(
        "[WeworkAPI] Conversation user resolved: elapsed_ms=%d user_id=%s",
        (time.perf_counter() - started) * 1000,
        user_id,
    )
    return await native.conversation_detail(db, user_id, conversation_id, limit, before)


async def cancel_response(
    response_id: str,
    db: Session,
    user: User,
):
    return await service.cancel_response(db, user.id, response_id)


@router.get("/models")
def list_models(
    execution: Literal["wework"] = "wework",
    db: Session = Depends(get_db),
    user: User = Depends(current_api_user),
):
    return models.list_models(db, user)
