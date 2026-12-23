# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Capability Center marketplace endpoints."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.models.user import User
from app.schemas.resource_library import (
    ResourceLibraryAgentBindings,
    ResourceLibraryAgentBindingsUpdateRequest,
    ResourceLibraryCreateListingRequest,
    ResourceLibraryInstall,
    ResourceLibraryInstallList,
    ResourceLibraryInstallRequest,
    ResourceLibraryListing,
    ResourceLibraryPublicationUpdateRequest,
    ResourceLibraryReferenceUsage,
)
from app.schemas.resource_search import ResourceSearchResponse
from app.services.resource_library_service import resource_library_service
from app.services.resource_search import search_resources

router = APIRouter()
PUBLIC_TEAM_ICON_ASSET_TYPE = "public_team_icon"


def _parse_tags(tags: str | None) -> list[str]:
    return [item.strip() for item in (tags or "").split(",") if item.strip()]


def get_agent_bindings(
    agent_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """Get all effective scopes that reference an owned Agent."""
    return resource_library_service.get_agent_bindings(
        db,
        agent_id=agent_id,
        current_user=current_user,
    )


def sync_agent_bindings(
    agent_id: int,
    request: ResourceLibraryAgentBindingsUpdateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """Replace extra group references to an owned Agent."""
    return resource_library_service.sync_agent_bindings(
        db,
        agent_id=agent_id,
        group_names=request.group_names,
        current_user=current_user,
    )
