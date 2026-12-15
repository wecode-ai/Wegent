# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Explicit collaboration grants, separate from Team and project authorization."""

from sqlalchemy import BigInteger, cast, or_, select, union_all
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement, Select

from app.models.kind import Kind
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.services.cloud_project_visibility import (
    readable_workspace_grant_ids,
    user_memberships,
    workspace_grant_key,
)

COLLABORATION_AGENT = "CollaborationAgent"


def _workspace_is_readable(db: Session, user_id: int) -> ColumnElement[bool]:
    """Probe only the workspace of this grant when executing a single Team."""
    member = (
        user_memberships(user_id, ResourceType.WORKSPACE.value)
        .where(ResourceMember.resource_id == Kind.id)
        .correlate(Kind)
        .exists()
    )
    return (
        select(Kind.id)
        .where(
            Kind.id == cast(ResourceMember.entity_id, BigInteger),
            # Numeric casts alone also match non-canonical keys such as '12x'.
            workspace_grant_key(db, Kind.id) == ResourceMember.entity_id,
            Kind.kind == "CollaborationWorkspace",
            Kind.is_active.is_(True),
            or_(Kind.user_id == user_id, member),
        )
        .correlate(ResourceMember)
        .exists()
    )


def collaboration_agent_grants(
    db: Session, user_id: int, team_id: int | None = None
) -> Select:
    """Use the entity index for discovery and the resource key for single reads."""
    grants = select(
        ResourceMember.resource_id,
        ResourceMember.role,
        ResourceMember.invited_by_user_id,
    ).where(
        ResourceMember.resource_type == COLLABORATION_AGENT,
        ResourceMember.status == MemberStatus.APPROVED.value,
        ResourceMember.role.in_((BaseRole.Developer.value, BaseRole.Maintainer.value)),
    )
    if team_id is not None:
        grants = grants.where(ResourceMember.resource_id == team_id)
        workspace = _workspace_is_readable(db, user_id)
    else:
        workspace = ResourceMember.entity_id.in_(
            readable_workspace_grant_ids(db, user_id)
        )
    rows = union_all(
        grants.where(
            ResourceMember.entity_type == "user",
            ResourceMember.entity_id == str(user_id),
        ),
        grants.where(ResourceMember.entity_type == "workspace", workspace),
    ).subquery()
    return (
        select(rows.c.resource_id, rows.c.role)
        .join(Kind, Kind.id == rows.c.resource_id)
        .join(User, User.id == Kind.user_id)
        .where(
            Kind.kind == "Team",
            Kind.is_active.is_(True),
            Kind.user_id > 0,
            Kind.user_id == rows.c.invited_by_user_id,
            User.is_active.is_(True),
            ~Kind.namespace.startswith("projects/"),
        )
    )


def collaboration_agent_role(db: Session, team: Kind, user_id: int) -> str | None:
    """Retain the highest active role from direct and current workspace grants."""
    if user_id <= 0 or team.user_id == user_id:
        return None
    rows = db.execute(collaboration_agent_grants(db, user_id, team.id))
    role = None
    for _, role in rows:
        if role == BaseRole.Maintainer.value:
            break
    return role
