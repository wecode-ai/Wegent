# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Authenticate MCP sessions and task identities through the private socket."""

from dataclasses import dataclass, field, replace
from typing import Literal, Optional

from fastapi import HTTPException
from jose import jwt

from app.ipc.auth import is_project_group_task, session_identity, verify_task_token
from app.schemas.task_token import TaskTokenInfo

# Re-export from centralized auth service for backward compatibility
from app.services.auth.task_token import (
    TaskTokenData,
    create_task_token,
    extract_token_from_header,
)


def get_user_from_task_token(token: str) -> int | None:
    identity = verify_task_token(token)
    return identity.user_id if identity else None


@dataclass(frozen=True)
class MCPAuthInfo:
    """Authenticated identity available to an MCP tool invocation."""

    user_id: int
    user_name: str
    auth_type: Literal["user", "task"]
    task_id: Optional[int] = None
    subtask_id: Optional[int] = None
    project_group_execution: bool | None = False
    project_knowledge_base_ids: frozenset[int] = frozenset()
    device_manager_execution_id: int | None = None
    dispatch_id: str | None = None
    dispatch_role: str | None = None
    manager_agent_id: str | None = None
    task_identity: TaskTokenInfo | None = field(default=None, repr=False, compare=False)


def authenticate_mcp_token(
    token: str, *, allow_user_token: bool = False
) -> Optional[MCPAuthInfo]:
    """Authenticate a task token or, when allowed, a regular user JWT."""

    try:
        claims = jwt.get_unverified_claims(token)
    except Exception:
        return None

    if claims.get("type") == "task_token":
        token_info = verify_task_token(token)
        if token_info is None:
            return None
        return MCPAuthInfo(
            user_id=token_info.user_id,
            user_name=token_info.user_name,
            auth_type="task",
            task_id=token_info.task_id,
            subtask_id=token_info.subtask_id,
            project_group_execution=token_info.project_group_execution,
            device_manager_execution_id=token_info.device_manager_execution_id,
            dispatch_id=token_info.dispatch_id,
            dispatch_role=token_info.dispatch_role,
            manager_agent_id=token_info.manager_agent_id,
            task_identity=token_info,
        )

    if not allow_user_token:
        return None

    try:
        user = session_identity(token)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
        return None
    return MCPAuthInfo(
        user_id=user.user_id,
        user_name=user.user_name,
        auth_type="user",
    )


def scope_personal_resources(server_name: str, auth: MCPAuthInfo) -> MCPAuthInfo | None:
    from app.db.session import SessionLocal

    if auth.task_id is None or auth.task_id <= 0:
        return (
            None
            if auth.project_group_execution and server_name == "subscription"
            else auth
        )
    with SessionLocal() as db:
        if not is_project_group_task(db, auth):
            return auth
        if server_name != "knowledge":
            return None
        from app.ipc.tasks import default_ids
        from app.services.knowledge.task_knowledge_base_service import (
            task_knowledge_base_service,
        )

        ids = frozenset(default_ids(auth.task_id, auth.user_id))
        ids = ids.union(
            task_knowledge_base_service.get_bound_knowledge_base_ids(db, auth.task_id)
        )
        return replace(
            auth, project_group_execution=True, project_knowledge_base_ids=ids
        )


__all__ = [
    "TaskTokenData",
    "TaskTokenInfo",
    "create_task_token",
    "verify_task_token",
    "get_user_from_task_token",
    "extract_token_from_header",
    "MCPAuthInfo",
    "authenticate_mcp_token",
]
