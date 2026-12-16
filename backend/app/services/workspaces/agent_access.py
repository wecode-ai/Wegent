# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Explicit collaboration grants, separate from Team and project authorization."""

from collections.abc import Iterable

from sqlalchemy import BigInteger, LargeBinary, and_, cast, func, or_, select, union_all
from sqlalchemy.orm import Session, aliased
from sqlalchemy.sql import ColumnElement, Select
from sqlalchemy.sql.selectable import Subquery

from app.models.kind import Kind
from app.models.namespace import Namespace
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.namespace import GroupLevel, GroupRole
from app.services.cloud_project_visibility import resource_grant_key
from app.services.group_member_helper import NAMESPACE_RESOURCE_TYPE

COLLABORATION_AGENT = "CollaborationAgent"


def _exact_key(column: ColumnElement[str], key: str) -> ColumnElement[bool]:
    """Keep the index lookup and reject MySQL case and trailing-space aliases."""
    return and_(column == key, cast(column, LargeBinary) == key.encode())


def _approved(
    resource_type: str, roles: Iterable[BaseRole], *, by_entity: bool
) -> ColumnElement[bool]:
    approved = and_(
        _exact_key(ResourceMember.resource_type, resource_type),
        cast(ResourceMember.status, LargeBinary)
        == MemberStatus.APPROVED.value.encode(),
        cast(ResourceMember.role, LargeBinary).in_(
            role.value.encode() for role in roles
        ),
    )
    # Only discovery needs status as an index key. Single-Team reads use the
    # (resource_type, resource_id, entity_type) prefix to skip other users.
    if by_entity:
        return and_(approved, ResourceMember.status == MemberStatus.APPROVED.value)
    return approved


def _direct_user(user_id: int) -> ColumnElement[bool]:
    return and_(
        _exact_key(ResourceMember.entity_type, "user"),
        _exact_key(ResourceMember.entity_id, str(user_id)),
    )


def _group_grants(
    db: Session, grants: Select, user_id: int, *, single_team: bool
) -> Select:
    group_id = cast(ResourceMember.entity_id, BigInteger)
    # A numeric cast alone also accepts non-canonical keys such as "01".
    grants = grants.where(
        _exact_key(ResourceMember.entity_type, "namespace"),
        cast(ResourceMember.entity_id, LargeBinary) == cast(group_id, LargeBinary),
    )
    members = select(ResourceMember.resource_id).where(
        _approved(NAMESPACE_RESOURCE_TYPE, GroupRole, by_entity=not single_team),
        _direct_user(user_id),
    )
    groups = select(Namespace.id).where(
        Namespace.id > 0,
        Namespace.is_active.is_(True),
        cast(Namespace.level, LargeBinary) == GroupLevel.group.value.encode(),
    )
    if single_team:
        # Probe only groups granted this Team.
        member = members.where(ResourceMember.resource_id == Namespace.id)
        group = groups.where(
            Namespace.id == group_id,
            or_(
                Namespace.owner_user_id == user_id, member.correlate(Namespace).exists()
            ),
        )
        return grants.where(group.correlate(ResourceMember).exists())

    # Start discovery at the user's owner and membership indexes independently.
    owned = groups.where(Namespace.owner_user_id == user_id)
    joined = groups.where(Namespace.id.in_(members), Namespace.owner_user_id != user_id)
    available = union_all(owned, joined).subquery()
    return grants.where(
        ResourceMember.entity_id.in_(select(resource_grant_key(db, available.c.id)))
    )


def _grant_sources(
    db: Session, user_id: int, *, single_team: bool
) -> tuple[Select, Select, Select]:
    grants = select(
        ResourceMember.id.label("grant_id"),
        ResourceMember.resource_id,
        ResourceMember.role,
        ResourceMember.invited_by_user_id,
    ).where(
        _approved(
            COLLABORATION_AGENT,
            (BaseRole.Developer, BaseRole.Maintainer),
            by_entity=not single_team,
        )
    )
    if single_team:
        grants = grants.where(
            ResourceMember.resource_id == Kind.id,
            ResourceMember.invited_by_user_id == Kind.user_id,
        ).correlate(Kind)
    return (
        grants.where(_direct_user(user_id)),
        _group_grants(db, grants, user_id, single_team=single_team),
        # Instance-wide grants are use-only. Keep the exact entity key in a
        # separate indexed branch, never in the project or maintenance lookup.
        grants.where(
            user_id > 0,
            ResourceMember.invited_by_user_id != user_id,
            _exact_key(ResourceMember.entity_type, "everyone"),
            _exact_key(ResourceMember.entity_id, "all"),
            _exact_key(ResourceMember.role, BaseRole.Developer.value),
        ),
    )


def _active_team() -> ColumnElement[bool]:
    return and_(
        Kind.kind == "Team",
        Kind.is_active.is_(True),
        Kind.user_id > 0,
        User.is_active.is_(True),
        ~Kind.namespace.startswith("projects/"),
    )


def _can_offer_group_resources(db: Session) -> ColumnElement[bool]:
    """Only a live Owner of the Team's own Wegent group can offer its resources."""
    grantor = resource_grant_key(db, Kind.user_id)
    owner = (
        select(ResourceMember.id)
        .where(
            ResourceMember.resource_id == Namespace.id,
            _approved(NAMESPACE_RESOURCE_TYPE, (GroupRole.Owner,), by_entity=False),
            _exact_key(ResourceMember.entity_type, "user"),
            ResourceMember.entity_id == grantor,
            cast(ResourceMember.entity_id, LargeBinary) == cast(grantor, LargeBinary),
        )
        .correlate(Namespace, Kind)
        .exists()
    )
    return (
        select(Namespace.id)
        .where(
            Namespace.name == Kind.namespace,
            cast(Namespace.name, LargeBinary) == cast(Kind.namespace, LargeBinary),
            Namespace.id > 0,
            Namespace.is_active.is_(True),
            _exact_key(Namespace.level, GroupLevel.group.value),
            or_(Namespace.owner_user_id == Kind.user_id, owner),
        )
        .correlate(Kind)
        .exists()
    )


def _provided(db: Session, rows: Subquery, resource: str) -> ColumnElement[bool]:
    """Probe the exact parent grant and project only current availability."""
    target = aliased(Kind)
    # JSON null still marks a workspace-owned record. Match the SQL gateway.
    workspace_marker = (
        func.json_type if db.get_bind().dialect.name == "sqlite" else func.json_extract
    )(target.json, "$.spec.workspaceOwnerId")
    parent = resource_grant_key(db, rows.c.grant_id)
    return (
        select(ResourceMember.id)
        .join(target, target.id == ResourceMember.resource_id)
        .where(
            _approved(
                f"CollaborationAgent{resource}", (BaseRole.Developer,), by_entity=True
            ),
            _exact_key(ResourceMember.entity_type, "agent_grant"),
            ResourceMember.entity_id == parent,
            cast(ResourceMember.entity_id, LargeBinary) == cast(parent, LargeBinary),
            ResourceMember.invited_by_user_id == rows.c.invited_by_user_id,
            target.user_id > 0,
            or_(
                and_(
                    target.user_id == Kind.user_id,
                    _exact_key(target.namespace, "default"),
                ),
                and_(
                    Kind.namespace != "default",
                    cast(target.namespace, LargeBinary)
                    == cast(Kind.namespace, LargeBinary),
                    _can_offer_group_resources(db),
                ),
            ),
            _exact_key(target.kind, resource),
            target.is_active.is_(True),
            workspace_marker.is_(None),
        )
        .correlate(rows, Kind)
        .exists()
    )


def collaboration_agent_grants(db: Session, user_id: int) -> Select:
    """Keep every active role for the catalog's maintenance decision."""
    rows = union_all(*_grant_sources(db, user_id, single_team=False)).subquery()
    return _grant_projection(db, rows)


def project_agent_resources(db: Session, project_id: str) -> Select:
    """A project binding cannot inherit the inviting user's personal grants."""
    rows = (
        select(
            ResourceMember.id.label("grant_id"),
            ResourceMember.resource_id,
            ResourceMember.role,
            ResourceMember.invited_by_user_id,
        )
        .where(
            _approved(COLLABORATION_AGENT, (BaseRole.Developer,), by_entity=True),
            _exact_key(ResourceMember.entity_type, "project"),
            _exact_key(ResourceMember.entity_id, project_id),
        )
        .subquery()
    )
    return _grant_projection(db, rows)


def _grant_projection(db: Session, rows: Subquery) -> Select:
    return (
        select(
            rows.c.resource_id,
            rows.c.role,
            _provided(db, rows, "Device").label("device"),
            _provided(db, rows, "Model").label("model"),
        )
        .join(Kind, Kind.id == rows.c.resource_id)
        .join(User, User.id == Kind.user_id)
        .where(_active_team(), Kind.user_id == rows.c.invited_by_user_id)
    )


def has_collaboration_agent_grant(db: Session, team: Kind, user_id: int) -> bool:
    """Runtime use needs only the first valid grant, starting with the user key."""
    if user_id <= 0 or team.user_id == user_id:
        return False
    sources = _grant_sources(db, user_id, single_team=True)
    authorized = (
        select(Kind.id)
        .join(User, User.id == Kind.user_id)
        .where(
            Kind.id == team.id,
            _active_team(),
            or_(*(source.exists() for source in sources)),
        )
    )
    return bool(db.scalar(select(authorized.exists())))
