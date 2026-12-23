# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin user management endpoints."""

import asyncio
import threading
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_admin_user, get_password_hash
from app.models.user import User
from app.schemas.admin import (
    AdminUserCreate,
    AdminUserListResponse,
    AdminUserResponse,
    AdminUserUpdate,
    PasswordReset,
    RoleUpdate,
)
from app.services.k_batch import apply_default_resources_async
from app.services.user import user_service

router = APIRouter()


def _user_to_response(user: User) -> AdminUserResponse:
    """Convert User model to AdminUserResponse."""
    return AdminUserResponse(
        id=user.id,
        user_name=user.user_name,
        email=user.email,
        role=user.role,
        auth_source=user.auth_source,
        is_active=user.is_active,
        created_at=user.created_at,
        updated_at=user.updated_at,
    )


async def create_user(
    user_data: AdminUserCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Create a new user (admin only)
    """
    # Check if username already exists
    existing_user = db.query(User).filter(User.user_name == user_data.user_name).first()
    if existing_user:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"User with username '{user_data.user_name}' already exists",
        )

    # Validate password for password auth source
    if user_data.auth_source == "password" and not user_data.password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password is required for password authentication",
        )

    # Create user
    password_hash = (
        get_password_hash(user_data.password)
        if user_data.password
        else get_password_hash("oidc_placeholder")
    )
    new_user = User(
        user_name=user_data.user_name,
        email=user_data.email,
        password_hash=password_hash,
        role=user_data.role,
        auth_source=user_data.auth_source,
        is_active=True,
        git_info=[],
        preferences="{}",
    )
    db.add(new_user)
    db.commit()
    db.refresh(new_user)

    # Apply default resources for the new user in a background thread
    def run_async_task():
        asyncio.run(apply_default_resources_async(new_user.id))

    thread = threading.Thread(target=run_async_task, daemon=True)
    thread.start()

    return _user_to_response(new_user)


async def delete_user(
    user_id: int = Path(..., description="User ID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Delete a user (hard delete - permanently removes the user from database)
    """
    # Query user directly to avoid decrypt_user_git_info modifying the object
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"User with id {user_id} not found",
        )

    # Prevent admin from deleting themselves
    if user.id == current_user.id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot delete your own account",
        )

    # Hard delete - permanently remove the user
    db.delete(user)
    db.commit()

    return None
