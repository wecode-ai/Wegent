"""Human project membership operations for the shared project-space MCP."""

from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.mcp_server.auth import MCPAuthInfo
from app.schemas.base_role import BaseRole
from app.schemas.cloud_project import CloudProjectMemberCreate, CloudProjectMemberUpdate
from app.services.auth.task_token import is_project_group_task
from app.services.cloud_projects.access import require_cloud_project_role
from app.services.cloud_projects.service import cloud_project_service
from app.services.user import user_service

from .protocol import failure

TOOLS = {
    "list_space_members",
    "search_space_member_candidates",
    "add_space_member",
    "update_space_member",
    "remove_space_member",
}


def require_personal_context(db: Session, token: MCPAuthInfo) -> None:
    from app.mcp_server.tools.wework_space import _board_context

    if is_project_group_task(db, token) or _board_context(db, token).get(
        "dispatch_role"
    ):
        raise failure(
            "scope_violation",
            "Issue dispatch does not grant project member management",
            403,
        )


def call(db: Session, token: MCPAuthInfo, name: str, args: dict[str, Any]) -> dict:
    from app.mcp_server.tools.wework_space import _space_id

    require_personal_context(db, token)
    space = args["space"]
    if space["project_store"] != "backend":
        raise failure(
            "unsupported_operation",
            "Local projects do not support shared project members",
        )
    resolved = _space_id(db, token, space["space_id"])
    try:
        project_id = int(resolved)
    except ValueError as error:
        raise failure(
            "invalid_request", "Backend space_id must be an integer"
        ) from error
    actor = token.user_id
    try:
        return _project_members(db, project_id, actor, name, args)
    except HTTPException as error:
        if error.status_code == 403 and isinstance(error.detail, str):
            raise failure("permission_denied", error.detail, 403) from error
        if error.status_code == 409 and isinstance(error.detail, str):
            raise failure("no_direct_membership", error.detail, 409) from error
        raise


def _project_members(
    db: Session, project_id: int, actor: int, name: str, args: dict[str, Any]
) -> dict:
    if name == "list_space_members":
        access = require_cloud_project_role(db, project_id, actor)
        project = access.project
        return {
            "members": cloud_project_service.list_members_for_access(db, access, actor),
            "membership_mode": project.membership_mode,
            "version": project.version,
        }
    if name == "search_space_member_candidates":
        require_cloud_project_role(db, project_id, actor, BaseRole.Maintainer)
        query = args["query"].strip()
        if not query:
            raise failure("invalid_request", "A username or email query is required")
        users = user_service.search_active_users(db, actor, query)
        return {
            "users": [
                {"id": u.id, "user_name": u.user_name, "email": u.email} for u in users
            ]
        }

    user_id = args["user_id"]
    if name == "add_space_member":
        values = CloudProjectMemberCreate(
            user_id=user_id, role=args.get("role", "Developer")
        )
        return cloud_project_service.add_member(
            db, project_id, actor, values, preserve_existing=True
        )
    if name == "update_space_member":
        fields = {
            key: args[key] for key in ("role", "capability_description") if key in args
        }
        if not fields:
            raise failure("invalid_request", "Specify a role or capability_description")
        return cloud_project_service.update_member(
            db, project_id, user_id, actor, CloudProjectMemberUpdate(**fields)
        )

    inherited = cloud_project_service.remove_member(db, project_id, user_id, actor)
    return {
        "user_id": user_id,
        "direct_role": None,
        "inherited_role": inherited,
        "role": inherited,
    }
