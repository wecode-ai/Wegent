# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.models.user import User
from app.schemas.bot import BotCreate, BotDetail, BotInDB, BotUpdate
from app.services.adapters import bot_kinds_service

router = APIRouter()


def create_bot(
    bot_create: BotCreate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """Create new Bot"""
    bot_dict = bot_kinds_service.create_with_user(
        db=db, obj_in=bot_create, user_id=current_user.id
    )
    return bot_dict
