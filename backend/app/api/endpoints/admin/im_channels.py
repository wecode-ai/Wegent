# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin IM channel management endpoints.

IM channels are stored as Messager CRD in the kinds table with user_id=0.
"""

import logging
from datetime import datetime
from typing import Any, Dict, Optional, Set

from fastapi import APIRouter, Depends, HTTPException, Path, Query, status
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.models.kind import Kind
from app.models.user import User
from app.schemas.im_channel import (
    IMChannelCreate,
    IMChannelListResponse,
    IMChannelResponse,
    IMChannelStatus,
    IMChannelUpdate,
)
from app.services.channels import get_channel_manager
from shared.utils.crypto import decrypt_sensitive_data, encrypt_sensitive_data

router = APIRouter()
logger = logging.getLogger(__name__)

# CRD kind for IM channels
MESSAGER_KIND = "Messager"
MESSAGER_USER_ID = 0  # System-level resource

# Sensitive config keys that should be encrypted
SENSITIVE_CONFIG_KEYS: Set[str] = {
    "client_secret",
    "secret",
    "token",
    "access_token",
    "app_secret",
    "encrypt_key",
    "encoding_aes_key",
    "bot_token",
}


def _is_sensitive_key(key: str) -> bool:
    """Check if a config key is sensitive and should be encrypted."""
    key_lower = key.lower()
    return any(sk in key_lower for sk in SENSITIVE_CONFIG_KEYS)


def _encrypt_config(config: Dict[str, Any]) -> Dict[str, Any]:
    """Encrypt sensitive fields in config before storage."""
    encrypted = config.copy()
    for key, value in config.items():
        if (
            _is_sensitive_key(key)
            and isinstance(value, str)
            and value
            and value != "***"
        ):
            encrypted[key] = encrypt_sensitive_data(value)
    return encrypted


def _decrypt_config(config: Dict[str, Any]) -> Dict[str, Any]:
    """Decrypt sensitive fields in config for internal use."""
    decrypted = config.copy()
    for key, value in config.items():
        if _is_sensitive_key(key) and isinstance(value, str) and value:
            decrypted[key] = decrypt_sensitive_data(value)
    return decrypted


def _mask_config(config: Dict[str, Any]) -> Dict[str, Any]:
    """Mask sensitive fields in config for API response."""
    masked = config.copy()
    for key in masked:
        if _is_sensitive_key(key):
            masked[key] = "***"
    return masked


class IMChannelAdapter:
    """Adapter to make Kind behave like IMChannel for ChannelManager."""

    def __init__(self, kind: Kind):
        self._kind = kind
        spec = kind.json.get("spec", {})
        self.id = kind.id
        self.name = kind.name
        self.channel_type = spec.get("channelType", "dingtalk")
        self.is_enabled = spec.get("isEnabled", True)
        # Decrypt config for actual use
        self.config = _decrypt_config(spec.get("config", {}))
        self.default_team_id = spec.get("defaultTeamId", 0)
        self.default_model_name = spec.get("defaultModelName", "")

    def __repr__(self) -> str:
        return f"<IMChannelAdapter(id={self.id}, name='{self.name}', type='{self.channel_type}')>"
