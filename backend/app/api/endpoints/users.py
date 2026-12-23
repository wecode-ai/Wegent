# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
import json
import logging
from typing import Literal, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status
from pydantic import BaseModel, ValidationError
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.models.subtask_context import ContextStatus, ContextType
from app.models.system_config import SystemConfig
from app.models.user import User
from app.schemas.admin import (
    QuickAccessTeam,
)
from app.schemas.quick_launch import (
    QuickLaunchFunctionConfig,
    QuickLaunchPreparePresetRequest,
    QuickLaunchPreparePresetResponse,
)
from app.schemas.subscription import NotificationChannelInfo
from app.schemas.subtask_context import AttachmentDetailResponse
from app.schemas.user import GitTokenOrderUpdate, UserCreate, UserInDB, UserUpdate
from app.services.adapters.team_kinds import RecentTeamMode, team_kinds_service
from app.services.auth import (
    extract_token_from_header,
    verify_task_token,
)
from app.services.auth.task_token import is_project_group_task
from app.services.context import context_service
from app.services.kind import kind_service
from app.services.subscription.notification_service import (
    subscription_notification_service,
)
from app.services.user import user_service
from app.services.user_mcp_service import user_mcp_service
from app.services.user_runtime_config import (
    UserRuntimeConfigError,
    UserRuntimeConfigSyncError,
    user_runtime_config_service,
)
from shared.telemetry.decorators import trace_sync
from shared.utils.crypto import encrypt_sensitive_data_with_embedded_iv

router = APIRouter()
logger = logging.getLogger(__name__)


# ==================== Feature Flags ====================


class FeatureFlags(BaseModel):
    """System-level feature flags for the frontend"""

    memory_enabled: bool = False  # Whether long-term memory service is available


class MCPProviderServiceConfigRequest(BaseModel):
    """User-scoped MCP provider service configuration."""

    enabled: bool = False
    url: str = ""
    # Optional so clients that predate OAuth keep the stored mode instead of
    # silently resetting an OAuth-authorized service back to a personal URL.
    auth_mode: Optional[Literal["url", "oauth"]] = None


class MCPProviderServiceConfigResponse(BaseModel):
    """Response model for an MCP provider service configuration."""

    provider_id: str
    service_id: str
    server_name: str
    detail_url: str
    enabled: bool = False
    url: str = ""
    auth_mode: str = "url"
    oauth_supported: bool = False
    oauth_connected: bool = False
    oauth_expires_at: Optional[int] = None
    oauth_account: Optional[str] = None


class UserRuntimeConfigResponse(BaseModel):
    """Public status for a user-scoped runtime configuration."""

    runtime: str
    display_name: str
    use_user_config: bool = False
    use_proxy: bool = False
    configured: bool = False
    target_path: str
    auth_json_sha256: Optional[str] = None
    auth_json_updated_at: Optional[str] = None
    proxy_configured: bool = False
    proxy_url_masked: str = ""
    proxy_updated_at: Optional[str] = None
    updated_at: Optional[str] = None


class UserProxyConfigResponse(BaseModel):
    """Public status for a user-scoped proxy configuration."""

    configured: bool = False
    proxy_url_masked: str = ""
    proxy_updated_at: Optional[str] = None
    updated_at: Optional[str] = None


class UserRuntimeConfigUpdateRequest(BaseModel):
    """Update request for runtime config preferences."""

    use_user_config: bool


class UserRuntimeAuthJsonRequest(BaseModel):
    """Request body for uploading runtime auth JSON."""

    auth_json: str


class UserProxyConfigRequest(BaseModel):
    """Request body for saving a user proxy URL."""

    proxy_url: str = ""


class UserRuntimeConfigImportRequest(BaseModel):
    """Request body for importing runtime auth JSON from one local device."""

    device_id: str


class WegentRuntimeUserResponse(BaseModel):
    """Encrypted user information for sandbox runtime clients."""

    user: str


async def delete_git_token(
    git_domain: str,
    git_info_id: Optional[str] = Query(
        None, description="Unique ID of the git_info entry to delete"
    ),
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """Delete a specific git token

    Args:
        git_domain: Git domain (required for backward compatibility)
        git_info_id: Unique ID of the git_info entry (preferred, for precise deletion)

    If git_info_id is provided, it will be used for precise deletion.
    Otherwise, falls back to deleting by domain (may delete multiple tokens).
    """
    try:
        user = user_service.delete_git_token(
            db=db, user=current_user, git_info_id=git_info_id, git_domain=git_domain
        )
        # Explicitly convert ORM object to Pydantic model to avoid
        # session access during response serialization
        return UserInDB(
            id=user.id,
            user_name=user.user_name,
            email=user.email,
            is_active=user.is_active,
            git_info=user.git_info,
            preferences=user.preferences,
            role=user.role,
            auth_source=user.auth_source,
            created_at=user.created_at,
            updated_at=user.updated_at,
        )
    except Exception as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))


async def reorder_git_tokens(
    order: GitTokenOrderUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """Persist the display and selection priority of Git tokens."""
    return user_service.reorder_git_tokens(
        db=db, user=current_user, ordered_keys=order.ordered_keys
    )


def create_user(
    user_create: UserCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_admin_user),
):
    """Create new user (admin only)"""
    user = user_service.create_user(db=db, obj_in=user_create)
    # Explicitly convert ORM object to Pydantic model to avoid
    # session access during response serialization
    return UserInDB(
        id=user.id,
        user_name=user.user_name,
        email=user.email,
        is_active=user.is_active,
        git_info=user.git_info,
        preferences=user.preferences,
        role=user.role,
        auth_source=user.auth_source,
        created_at=user.created_at,
        updated_at=user.updated_at,
    )


QUICK_ACCESS_CONFIG_KEY = "quick_access_recommended"
QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY = "quick_launch_functions"


def _get_system_config_value(db: Session, key: str) -> tuple[int, dict]:
    config = db.query(SystemConfig).filter(SystemConfig.config_key == key).first()
    if not config:
        return 0, {}
    return config.version, config.config_value or {}


def _quick_access_team_from_data(team: dict) -> QuickAccessTeam:
    return QuickAccessTeam(
        id=int(team["id"]),
        name=str(team.get("name") or f"Team {team['id']}"),
        display_name=team.get("displayName") or team.get("display_name"),
        is_system=int(team.get("user_id") or 0) == 0,
        recommended_mode=team.get("recommended_mode") or "both",
        agent_type=team.get("agent_type"),
    )


def _load_quick_launch_function_configs(
    raw_functions: object,
) -> list[QuickLaunchFunctionConfig]:
    if not isinstance(raw_functions, list):
        logger.warning(
            "Skipping quick launch functions config because it is not a list"
        )
        return []

    function_configs: list[QuickLaunchFunctionConfig] = []
    for index, item in enumerate(raw_functions):
        if not isinstance(item, dict):
            logger.warning(
                "Skipping invalid quick launch function config at index %s: expected object",
                index,
            )
            continue

        try:
            function_configs.append(QuickLaunchFunctionConfig(**item))
        except ValidationError as exc:
            logger.warning(
                "Skipping invalid quick launch function config at index %s: %s",
                index,
                exc,
            )

    return function_configs


def _find_enabled_quick_launch_function(
    function_configs: list[QuickLaunchFunctionConfig],
    function_id: str,
) -> Optional[QuickLaunchFunctionConfig]:
    for config in function_configs:
        if config.id == function_id and config.enabled:
            return config
    return None


def _is_ready_attachment_context(context: object) -> bool:
    return bool(
        context
        and getattr(context, "context_type", None) == ContextType.ATTACHMENT.value
        and getattr(context, "status", None) == ContextStatus.READY.value
    )


@trace_sync("get_user_recent_teams", "users.api")
def get_user_recent_teams(
    is_code: bool = False,
    include_fallback: bool = True,
    mode: RecentTeamMode | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> list[QuickAccessTeam]:
    """Run synchronous recent-team queries in FastAPI's worker pool."""
    teams = team_kinds_service.get_recent_accessible_teams(
        db,
        user_id=current_user.id,
        is_code=is_code,
        include_fallback=include_fallback,
        mode=mode,
    )
    return [_quick_access_team_from_data(team) for team in teams]


async def prepare_quick_launch_preset(
    request: QuickLaunchPreparePresetRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Prepare a system quick launch preset for the current user.

    Source attachments configured by admins are templates. They are copied into
    current-user-owned, unlinked attachments before the normal send flow uses
    them.
    """
    _, function_config = _get_system_config_value(db, QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY)
    function_configs = _load_quick_launch_function_configs(
        function_config.get("functions", [])
    )
    config = _find_enabled_quick_launch_function(
        function_configs,
        request.function_id,
    )
    if not config:
        raise HTTPException(status_code=404, detail="Quick launch function not found")

    if not kind_service.get_team_by_id(config.team_id):
        raise HTTPException(
            status_code=404, detail="Quick launch target team not found"
        )

    preset = next(
        (item for item in config.input_presets if item.id == request.preset_id),
        None,
    )
    if not preset:
        raise HTTPException(status_code=404, detail="Quick launch preset not found")

    attachments: list[AttachmentDetailResponse] = []
    for source_attachment_id in preset.source_attachment_ids:
        source_context = context_service.get_context_optional(
            db,
            source_attachment_id,
        )
        if not _is_ready_attachment_context(source_context):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Quick launch preset attachment is unavailable",
            )

        copied_context = context_service.copy_attachment_for_user(
            db=db,
            source_context=source_context,
            target_user_id=current_user.id,
            source_metadata={
                "source": "quick_launch_preset",
                "quick_launch_function_id": config.id,
                "quick_launch_preset_id": preset.id,
            },
        )
        attachments.append(AttachmentDetailResponse.from_context(copied_context))

    return QuickLaunchPreparePresetResponse(
        function_id=config.id,
        preset_id=preset.id,
        attachments=attachments,
    )


# ==================== Welcome Config (Slogan & Tips) ====================

CHAT_SLOGAN_TIPS_CONFIG_KEY = "chat_slogan_tips"

# Default slogan and tips configuration
DEFAULT_SLOGAN_TIPS_CONFIG = {
    "slogans": [
        {
            "id": 1,
            "zh": "今天有什么可以帮到你？",
            "en": "What can I help you with today?",
            "mode": "chat",
        },
        {
            "id": 2,
            "zh": "让我们一起写代码吧",
            "en": "Let's code together",
            "mode": "code",
        },
    ],
    "tips": [
        # Chat mode tips
        {
            "id": 1,
            "zh": "试试问我任何问题，我会尽力帮助你",
            "en": "Try asking me any question, I'll do my best to help",
            "mode": "chat",
        },
        {
            "id": 2,
            "zh": "你可以上传文件让我帮你分析和处理",
            "en": "You can upload files for me to analyze and process",
            "mode": "chat",
        },
        {
            "id": 3,
            "zh": "我可以帮你总结文档、翻译内容或回答问题",
            "en": "I can help you summarize documents, translate content, or answer questions",
            "mode": "chat",
        },
        # Code mode tips
        {
            "id": 4,
            "zh": "试试问我：帮我分析这段代码的性能问题",
            "en": "Try asking: Help me analyze the performance issues in this code",
            "mode": "code",
        },
        {
            "id": 5,
            "zh": "我可以帮你生成代码、修复 Bug 或重构现有代码",
            "en": "I can help you generate code, fix bugs, or refactor existing code",
            "mode": "code",
        },
        {
            "id": 6,
            "zh": "试试让我帮你编写单元测试或文档",
            "en": "Try asking me to write unit tests or documentation",
            "mode": "code",
        },
        {
            "id": 7,
            "zh": "我可以解释复杂的代码逻辑，帮助你理解代码库",
            "en": "I can explain complex code logic and help you understand the codebase",
            "mode": "code",
        },
        # Both modes tips
        {
            "id": 8,
            "zh": "选择合适的智能体团队可以获得更好的回答",
            "en": "Choosing the right agent team can get you better answers",
            "mode": "both",
        },
    ],
}


# Config key for admin setup completion status
ADMIN_SETUP_CONFIG_KEY = "admin_setup_completed"


class UserSearchItem(BaseModel):
    """User search result item"""

    id: int
    user_name: str
    email: Optional[str] = None


class SearchUsersResponse(BaseModel):
    """User search response"""

    users: list[UserSearchItem]
    total: int


# ==================== Default Teams Configuration ====================


# ==================== User Search ====================


# ==================== Available Notification Channels ====================
