# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Administrative plugin mirror and submission review endpoints."""

from fastapi import APIRouter, Depends, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.models.user import User
from app.schemas.installed_plugin import (
    PluginSubmissionItem,
    PluginSubmissionListResponse,
    PluginSubmissionReviewRequest,
    PluginUpstreamCreateRequest,
    PluginUpstreamItem,
    PluginUpstreamListResponse,
    PluginUpstreamUpdateRequest,
    PluginVisibilityGrantRequest,
)
from app.services.plugin_marketplace_service import plugin_marketplace_service

router = APIRouter(prefix="/plugins")


def grant_plugin_visibility(
    plugin_id: int,
    request: PluginVisibilityGrantRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> None:
    del current_user
    plugin_marketplace_service.grant_plugin_visibility(
        db,
        plugin_id=plugin_id,
        entity_type=request.entityType,
        entity_id=request.entityId,
    )


def review_plugin_submission(
    submission_id: int,
    request: PluginSubmissionReviewRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> PluginSubmissionItem:
    return plugin_marketplace_service.review_submission(
        db,
        reviewer_user_id=current_user.id,
        submission_id=submission_id,
        approved=request.approved,
        note=request.note,
    )
