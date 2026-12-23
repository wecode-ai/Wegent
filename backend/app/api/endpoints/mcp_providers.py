# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
import json
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.schemas.mcp_providers import (
    MCPProviderKeysRequest,
    MCPProviderKeysResponse,
    MCPProviderListResponse,
    MCPServerListResponse,
    MCPTestRequest,
    MCPTestResponse,
    MCPToolInfo,
)
from app.schemas.user import MCPProviderKeys, UserInDB, UserPreferences, UserUpdate
from app.services.mcp_providers.security import encrypt_mcp_provider_keys
from app.services.mcp_providers.service import MCPProviderService
from app.services.user import user_service
from chat_shell.tools.mcp.client import MCPClient
from shared.logger import setup_logger

router = APIRouter(tags=["mcp-providers"])
logger = setup_logger("api.mcp_providers")


async def list_mcp_providers(
    current_user: UserInDB = Depends(security.get_current_user),
) -> MCPProviderListResponse:
    """List all available MCP providers"""
    # Parse preferences from JSON string
    parsed_prefs = _parse_user_preferences(current_user.preferences)
    providers = MCPProviderService.list_providers(parsed_prefs)
    return MCPProviderListResponse(providers=providers)


def _parse_user_preferences(prefs_data: Optional[str]) -> UserPreferences:
    """Parse user preferences from JSON string or return default"""
    if not prefs_data:
        return UserPreferences()
    try:
        if isinstance(prefs_data, str):
            prefs_dict = json.loads(prefs_data)
            return UserPreferences.model_validate(prefs_dict)
        return UserPreferences.model_validate(prefs_data)
    except Exception:
        return UserPreferences()


async def update_mcp_provider_keys(
    keys: MCPProviderKeysRequest,
    db: Session = Depends(get_db),
    current_user: UserInDB = Depends(security.get_current_user),
) -> MCPProviderKeysResponse:
    """Update MCP provider API keys for current user"""
    try:
        # Parse existing preferences from JSON string
        existing_prefs = _parse_user_preferences(current_user.preferences)

        # Get existing keys or create new
        existing_keys = existing_prefs.mcp_provider_keys or MCPProviderKeys()

        # Merge all configured provider fields, including extension providers.
        updated_key_values = existing_keys.model_dump()
        updated_key_values.update(keys.model_dump(exclude_none=True))
        updated_keys = MCPProviderKeys(**updated_key_values)
        existing_prefs.mcp_provider_keys = encrypt_mcp_provider_keys(updated_keys)

        # Update user via service
        user_update = UserUpdate(preferences=existing_prefs)
        user_service.update_current_user(
            db=db,
            user=current_user,
            obj_in=user_update,
        )

        return MCPProviderKeysResponse(
            success=True,
            message="MCP provider keys updated successfully",
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Failed to update MCP provider keys: {str(e)}",
        )
