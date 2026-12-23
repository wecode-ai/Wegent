# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Personal API key access to Wework Runtime conversations."""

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


def current_api_user(
    request: Request,
    db: Session = Depends(get_db),
) -> User:
    token = get_api_key_from_header(
        authorization=request.headers.get("Authorization", ""),
        x_api_key=request.headers.get("X-API-Key", ""),
        wegent_source="",
    )
    user = verify_api_key(db, token) if token else None
    if user is None:
        raise HTTPException(
            401,
            "A valid personal Wegent API key is required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


@trace_async("wework_api.devices", "wework.api")
async def list_devices(
    db: Session = Depends(get_db),
    user: User = Depends(current_api_user),
) -> WeworkDeviceList:
    devices = await device_service.get_all_devices(db, user.id)
    return WeworkDeviceList(data=[WeworkDevice(**device) for device in devices])


async def cancel_response(
    response_id: str,
    db: Session,
    user: User,
):
    return await service.cancel_response(db, user.id, response_id)


def list_models(
    execution: Literal["wework"] = "wework",
    db: Session = Depends(get_db),
    user: User = Depends(current_api_user),
):
    return models.list_models(db, user)
