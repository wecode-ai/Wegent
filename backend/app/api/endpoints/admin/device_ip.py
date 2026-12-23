# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin lookup for a device's directly reachable Executor gateway."""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import (
    get_admin_user,
    get_current_user_flexible_for_executor,
)
from app.models.kind import Kind
from app.models.user import User
from app.services.device.device_gateway_address import reported_device_address

router = APIRouter()


class AdminDeviceIpResponse(BaseModel):
    """The directly reachable IP and Executor gateway port for a device."""

    device_id: str
    ip_address: Optional[str]
    port: Optional[int]
    observed_at: Optional[str]
