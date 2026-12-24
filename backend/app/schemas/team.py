# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime
from typing import Any, List, Optional

from pydantic import BaseModel, Field

from app.schemas.bot import BotInDB
from app.schemas.kind import (
    ModeSpec,
    TeamDisplayConfig,
    TeamInputPlaceholder,
    TeamKnowledgeRerankPolicy,
)
from app.schemas.quick_launch import QuickPhraseMixin
from app.schemas.user import UserInDB


class BotSummary(BaseModel):
    """Bot summary model with only necessary fields for team list"""

    agent_config: Optional[dict[str, Any]] = None
    agent_name: Optional[str] = None
    shell_type: Optional[str] = None  # Shell type (e.g., "Chat", "Docker", "Dify")


class BotInfo(BaseModel):
    """Bot information model"""

    bot_id: int
    bot_prompt: Optional[str] = None
    role: Optional[str] = None
    requireConfirmation: Optional[bool] = (
        False  # Pipeline mode: pause after this stage for user confirmation
    )
    contextPassing: Optional[str] = (
        "none"  # Pipeline mode: message passed from this stage to the next stage
    )
    bot: Optional[BotSummary] = None


class BotDetailInfo(BotInfo):
    """Bot detail information model with bot object"""

    bot: BotInDB


class TeamBase(QuickPhraseMixin):
    """Team base model"""

    name: str
    displayName: Optional[str] = None  # Human-readable display name
    description: Optional[str] = None  # Team description
    collaboration_category: Optional[str] = Field(None, max_length=64)
    bots: List[BotInfo]
    workflow: Optional[dict[str, Any]] = None
    bind_mode: Optional[List[str]] = None  # ['chat', 'code'] or empty list for none
    mode_spec: Optional[ModeSpec] = None
    is_active: bool = True
    icon: Optional[str] = None  # Icon ID from preset icon library
    display_config: Optional[TeamDisplayConfig] = None
    inputPlaceholder: Optional[TeamInputPlaceholder] = None
    requires_workspace: Optional[bool] = (
        None  # Whether this team requires a workspace/repository (None = auto-infer)
    )
    knowledge_rerank: Optional[TeamKnowledgeRerankPolicy] = Field(
        default=None, exclude_if=lambda value: value is None
    )


class TeamCreate(TeamBase):
    """Team creation model"""

    namespace: str = (
        "default"  # Group namespace, defaults to 'default' for personal teams
    )


class TeamUpdate(QuickPhraseMixin):
    """Team update model"""

    name: Optional[str] = None
    displayName: Optional[str] = None  # Human-readable display name
    description: Optional[str] = None  # Team description
    collaboration_category: Optional[str] = Field(None, max_length=64)
    bots: Optional[List[BotInfo]] = None
    workflow: Optional[dict[str, Any]] = None
    bind_mode: Optional[List[str]] = None  # ['chat', 'code'] or empty list for none
    mode_spec: Optional[ModeSpec] = None
    is_active: Optional[bool] = None
    namespace: Optional[str] = None  # Group namespace
    icon: Optional[str] = None  # Icon ID from preset icon library
    display_config: Optional[TeamDisplayConfig] = None
    inputPlaceholder: Optional[TeamInputPlaceholder] = None
    requires_workspace: Optional[bool] = (
        None  # Whether this team requires a workspace/repository (None = auto-infer)
    )
    quick_phrases: Optional[List[str]] = None
    knowledge_rerank: Optional[TeamKnowledgeRerankPolicy] = None


class TeamInDB(TeamBase):
    """Database team model"""

    id: int
    user_id: int
    namespace: Optional[str] = "default"  # Group namespace
    created_at: datetime
    updated_at: datetime
    user: Optional[dict[str, Any]] = None
    share_status: int = 0  # 0-private, 1-sharing, 2-shared from others
    agent_type: Optional[str] = None  # agno, claude, dify, etc.
    bind_mode: Optional[List[str]] = None  # ['chat', 'code'] or empty list for none
    display_config: Optional[TeamDisplayConfig] = None
    recommended_mode: Optional[str] = (
        None  # 'chat', 'code', or 'both' - derived from bind_mode
    )
    publication_status: Optional[str] = None

    class Config:
        from_attributes = True


class TeamDetail(TeamBase):
    """Detailed team model with related entities"""

    id: int
    namespace: str = "default"
    user_id: int
    agent_type: Optional[str] = None
    recommended_mode: Optional[str] = None
    publication_status: Optional[str] = None
    bots: List[BotDetailInfo]
    created_at: datetime
    updated_at: datetime
    user: Optional[UserInDB] = None
    share_status: int = 0  # 0-private, 1-sharing, 2-shared from others

    class Config:
        from_attributes = True


class TeamListResponse(BaseModel):
    """Team paginated response model"""

    total: int
    items: list[TeamInDB]
