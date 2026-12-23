# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
API endpoints for task members (group chat) management.
"""

import logging
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.models.resource_member import MemberStatus as DBMemberStatus
from app.models.user import User
from app.schemas.task_invite import (
    InviteInfoResponse,
    InviteLinkResponse,
    JoinByInviteResponse,
)
from app.schemas.task_member import (
    AddMemberRequest,
)
from app.schemas.task_member import MemberStatus as SchemaMemberStatus
from app.schemas.task_member import (
    RemoveMemberResponse,
    TaskMemberListResponse,
    TaskMemberResponse,
)
from app.services.chat.webpage_ws_chat_emitter import get_extended_emitter
from app.services.task_invite_service import task_invite_service
from app.services.task_member_service import task_member_service

router = APIRouter()
logger = logging.getLogger(__name__)


# ============ Member Management API ============


def convert_to_group_chat(
    task_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Convert an existing task to a group chat.
    Only the task owner can convert a task to group chat.
    """
    # Only task owner can convert to group chat
    if not task_member_service.is_task_owner(db, task_id, current_user.id):
        raise HTTPException(
            status_code=403,
            detail="Only the task owner can convert this task to group chat",
        )

    # Convert the task
    converted = task_member_service.convert_to_group_chat(db, task_id)

    return {
        "message": (
            "Task converted to group chat successfully"
            if converted
            else "Task is already a group chat"
        ),
        "task_id": task_id,
        "is_group_chat": True,
    }


# ============ Invite Link API ============
