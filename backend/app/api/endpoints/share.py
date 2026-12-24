# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Knowledge base sharing and permission endpoints."""

from typing import Dict, Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.models.user import User
from app.schemas.share import (
    KBShareInfoResponse,
    MyKBPermissionResponse,
    MyPermissionSourcesResponse,
    PublicKnowledgeBaseResponse,
)
from app.services.share import (
    knowledge_share_service,
)

router = APIRouter()


@router.get(
    "/public/knowledge",
    response_model=PublicKnowledgeBaseResponse,
    summary="Get public knowledge base info",
)
def get_public_kb_info(
    token: str,
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(security.get_current_user_optional),
) -> PublicKnowledgeBaseResponse:
    """
    Get public knowledge base information by share token.

    Opaque tokens allow anonymous preview. Legacy locators require resource access.

    - **token**: Share token from URL
    """
    try:
        return knowledge_share_service.get_public_kb_info(
            db=db,
            share_token=token,
            viewer_id=current_user.id if current_user else None,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get(
    "/public/knowledge/redirect",
    response_model=Dict[str, str],
    summary="Get share token for KB redirect",
)
def get_kb_share_token(
    kb_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> Dict[str, str]:
    """
    Get share token for a knowledge base by ID.

    Requires existing resource access. Only owners may retrieve opaque bearers.

    - **kb_id**: Knowledge base ID
    """
    token = knowledge_share_service.get_share_token_by_kb_id(
        db=db,
        knowledge_base_id=kb_id,
        user_id=current_user.id,
    )
    if not token:
        raise HTTPException(status_code=404, detail="Share link not found")
    return {"share_token": token}


@router.get(
    "/KnowledgeBase/{resource_id}/my-permission",
    response_model=MyKBPermissionResponse,
    summary="Get my KnowledgeBase permission",
)
def get_my_kb_permission(
    resource_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> MyKBPermissionResponse:
    """
    Get current user's permission for a knowledge base.

    Returns permission level, creator status, and pending request info.

    - **resource_id**: Knowledge base ID
    """
    return knowledge_share_service.get_my_permission(
        db=db,
        knowledge_base_id=resource_id,
        user_id=current_user.id,
    )


@router.get(
    "/KnowledgeBase/{resource_id}/share-info",
    response_model=KBShareInfoResponse,
    summary="Get KnowledgeBase share info",
)
def get_kb_share_info(
    resource_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> KBShareInfoResponse:
    """
    Get knowledge base info for share page.

    Returns KB basic info and current user's permission status.
    Used by share link page to display KB info and handle permission requests.

    - **resource_id**: Knowledge base ID
    """
    try:
        return knowledge_share_service.get_kb_share_info(
            db=db,
            knowledge_base_id=resource_id,
            user_id=current_user.id,
        )
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e


@router.get(
    "/KnowledgeBase/{resource_id}/my-permission-sources",
    response_model=MyPermissionSourcesResponse,
    summary="Get my KnowledgeBase permission sources",
)
def get_my_kb_permission_sources(
    resource_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> MyPermissionSourcesResponse:
    """
    Get all permission sources for the current user on a knowledge base.

    Returns detailed information about how the current user has access:
    - Creator
    - Direct user-type permissions (via share link or direct add)
    - Entity-type permissions (via external resolvers)
    - Group membership (namespace)
    - Group chat binding (for personal KBs)

    - **resource_id**: Knowledge base ID
    """
    return knowledge_share_service.get_my_permission_sources(
        db=db,
        resource_id=resource_id,
        user_id=current_user.id,
    )
