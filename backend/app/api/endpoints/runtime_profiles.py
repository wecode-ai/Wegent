# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Wework Runtime profile endpoints."""

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_current_user
from app.models.user import User
from app.schemas.runtime_profile import (
    ProjectRuntimeDefaultUpdate,
    ProjectRuntimeDefaultView,
    RuntimeProfileCreate,
    RuntimeProfileUpdate,
    RuntimeProfileView,
)
from app.services.device_service import device_service
from app.services.runtime_profiles import runtime_profile_service

router = APIRouter()
project_router = APIRouter()
reference_router = APIRouter()


def create_runtime_profile(
    values: RuntimeProfileCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> RuntimeProfileView:
    return runtime_profile_service.create(db, current_user.id, values)


@reference_router.get(
    "/{project_id}/runtime-default",
    response_model=ProjectRuntimeDefaultView,
)
def get_project_runtime_default(
    project_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectRuntimeDefaultView:
    return runtime_profile_service.get_project_default(db, project_id, current_user.id)
