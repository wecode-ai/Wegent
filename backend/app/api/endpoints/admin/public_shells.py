# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin public shell management endpoints."""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.models.kind import Kind
from app.models.user import User
from app.schemas.admin import (
    PublicShellCreate,
    PublicShellListResponse,
    PublicShellResponse,
    PublicShellUpdate,
)

router = APIRouter()


def _get_shell_type(shell: Kind) -> Optional[str]:
    """Extract shellType from shell json spec."""
    if shell.json and isinstance(shell.json, dict):
        spec = shell.json.get("spec", {})
        if isinstance(spec, dict):
            return spec.get("shellType")
    return None
