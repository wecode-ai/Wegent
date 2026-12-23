# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Web administrator endpoints for enterprise plugin publication."""

from datetime import datetime

from fastapi import APIRouter, Depends, Header, Query
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.models.user import User
from app.schemas.plugin_publication import (
    AcceptPluginPublicationRequest,
    PluginPublicationRequestDetail,
    PluginPublicationRequestListResponse,
    ReconcilePluginPublicationRequest,
    ReturnPluginPublicationRequest,
)
from app.services.plugin_publication_idempotency import (
    plugin_publication_idempotency_service,
)
from app.services.plugin_publication_service import plugin_publication_service

router = APIRouter(prefix="/plugins/publication-requests")


def list_plugin_publication_requests(
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=20, ge=1, le=100),
    publication_status: str | None = Query(default=None, alias="status"),
    risk_level: str | None = Query(default=None, alias="riskLevel"),
    submitter: str | None = Query(default=None),
    query: str | None = Query(default=None),
    submitted_after: datetime | None = Query(default=None, alias="submittedAfter"),
    submitted_before: datetime | None = Query(default=None, alias="submittedBefore"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> PluginPublicationRequestListResponse:
    del current_user
    return plugin_publication_service.list_requests(
        db,
        user_id=None,
        is_admin=True,
        page=page,
        limit=limit,
        status=publication_status,
        risk_level=risk_level,
        submitter=submitter,
        query=query,
        submitted_after=submitted_after,
        submitted_before=submitted_before,
    )


def get_plugin_publication_request(
    request_id: int,
    revision: int | None = Query(default=None, ge=1),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> PluginPublicationRequestDetail:
    del current_user
    return plugin_publication_service.get_request(
        db,
        user_id=None,
        request_id=request_id,
        is_admin=True,
        revision_number=revision,
    )
