# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Task token authentication service.

This module provides task token generation and verification for executor and MCP Server.
Task tokens are JWT tokens that contain task_id, subtask_id, and user_id information,
allowing executors and MCP tools to authenticate requests and access user-specific resources.

Usage:
    # Generate token for task execution
    from app.services.auth import create_task_token
    token = create_task_token(task_id=1, subtask_id=2, user_id=3, user_name="admin")

    # Verify token
    from app.services.auth import verify_task_token
    token_info = verify_task_token(token)
    if token_info:
        print(f"User: {token_info.user_name}")
"""

import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional, Protocol

import jwt
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.core.config import settings

logger = logging.getLogger(__name__)


class TaskTokenData(BaseModel):
    """Data contained in a task token."""

    task_id: int
    subtask_id: int
    user_id: int
    user_name: str
    dispatch_id: Optional[str] = None
    dispatch_role: Optional[str] = None
    manager_agent_id: Optional[str] = None
    exp: Optional[int] = None  # Expiration timestamp


@dataclass
class TaskTokenInfo:
    """Decoded task token information."""

    task_id: int
    subtask_id: int
    user_id: int
    user_name: str
    dispatch_id: Optional[str] = None
    dispatch_role: Optional[str] = None
    manager_agent_id: Optional[str] = None
    device_manager_execution_id: Optional[int] = None
    expire_at: Optional[int] = None
    project_group_execution: Optional[bool] = False
    personal_runtime_control: bool = False


class _ScopedTask(Protocol):
    @property
    def project_group_execution(self) -> bool | None: ...

    @property
    def task_id(self) -> int | None: ...

    @property
    def user_id(self) -> int: ...


def is_project_group_task(db: Session, token: _ScopedTask) -> bool:
    """Recognize current signatures and the persisted scope of legacy managed Tasks."""
    if token.project_group_execution is not None:
        return token.project_group_execution
    if not token.task_id or token.task_id <= 0:
        return False
    from app.stores.tasks import task_store

    task = task_store.get_by_id(db, task_id=token.task_id, owner_user_id=token.user_id)
    if task is None or not isinstance(task.json, dict):
        return False
    metadata = task.json.get("metadata")
    labels = metadata.get("labels") if isinstance(metadata, dict) else None
    if not isinstance(labels, dict):
        return False
    return (
        labels.get("source") == "project_automation"
        and labels.get(
            "projectGroupExecution",
            labels.get("dispatchRole") == "executor"
            or labels.get("projectAutomationManagerSubtaskId") is not None,
        )
        is True
    )


def create_task_token(
    task_id: int,
    subtask_id: int,
    user_id: int,
    user_name: str,
    dispatch_id: Optional[str] = None,
    dispatch_role: Optional[str] = None,
    manager_agent_id: Optional[str] = None,
    expires_delta_minutes: int = 1440,  # 24 hours
    *,
    project_group_execution: bool = False,
    device_manager_execution_id: Optional[int] = None,
    personal_runtime_control: bool = False,
) -> str:
    """Create a task token for executor and MCP Server authentication.

    This token is used by:
    - Executor: To authenticate requests to backend APIs (skill downloads, attachments)
    - MCP Server: To authenticate tool requests and access user-specific resources

    Args:
        task_id: Task ID
        subtask_id: Subtask ID
        user_id: User ID
        user_name: User name
        expires_delta_minutes: Token expiration time in minutes (default 24 hours)

    Returns:
        JWT token string
    """
    expire = datetime.now(timezone.utc) + timedelta(minutes=expires_delta_minutes)
    payload = {
        "task_id": task_id,
        "subtask_id": subtask_id,
        "user_id": user_id,
        "user_name": user_name,
        "dispatch_id": dispatch_id,
        "dispatch_role": dispatch_role,
        "manager_agent_id": manager_agent_id,
        "exp": expire,
        "type": "task_token",
    }
    if project_group_execution:
        payload["project_group_execution"] = True
    if personal_runtime_control:
        payload["personal_runtime_control"] = True
    if device_manager_execution_id is not None:
        payload["device_manager_execution_id"] = device_manager_execution_id
    token = jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.ALGORITHM)
    return token


def verify_task_token(token: str) -> Optional[TaskTokenInfo]:
    """Verify a task token and extract its data.

    Args:
        token: JWT token string

    Returns:
        TaskTokenInfo if valid, None otherwise
    """
    try:
        payload = jwt.decode(
            token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
        )

        # Verify it's a task token
        if payload.get("type") != "task_token":
            logger.warning("Invalid token type: expected task_token")
            return None

        scope = payload.get("project_group_execution")
        if payload.get("device_manager_execution_id") is not None or str(
            payload.get("dispatch_id") or ""
        ).startswith("collaboration-group:"):
            scope = True
        return TaskTokenInfo(
            task_id=payload["task_id"],
            subtask_id=payload["subtask_id"],
            user_id=payload["user_id"],
            user_name=payload["user_name"],
            dispatch_id=payload.get("dispatch_id"),
            dispatch_role=payload.get("dispatch_role"),
            manager_agent_id=payload.get("manager_agent_id"),
            device_manager_execution_id=payload.get("device_manager_execution_id"),
            expire_at=payload.get("exp"),
            project_group_execution=scope if isinstance(scope, bool) else None,
            personal_runtime_control=payload.get("personal_runtime_control") is True,
        )
    except jwt.ExpiredSignatureError:
        logger.warning("Task token has expired")
        return None
    except jwt.InvalidTokenError as e:
        logger.warning(f"Invalid task token: {e}")
        return None
    except KeyError as e:
        logger.warning(f"Missing required field in task token: {e}")
        return None


def get_user_from_task_token(token: str) -> Optional[int]:
    """Extract user_id from a task token.

    Args:
        token: JWT token string

    Returns:
        user_id if valid, None otherwise
    """
    token_info = verify_task_token(token)
    if token_info:
        return token_info.user_id
    return None


def extract_token_from_header(authorization: str) -> Optional[str]:
    """Extract token from Authorization header.

    Args:
        authorization: Authorization header value (e.g., "Bearer <token>")

    Returns:
        Token string if valid format, None otherwise
    """
    if not authorization:
        return None

    parts = authorization.split()
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None

    return parts[1]
