# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Set-based relationship queries shared by collaboration authorization."""

from sqlalchemy import (
    Integer,
    String,
    and_,
    case,
    cast,
    func,
    or_,
    select,
)
from sqlalchemy.orm import Load, Query, Session
from sqlalchemy.sql import Select
from sqlalchemy.sql.selectable import Subquery

from app.models.cloud_project import CloudProject
from app.models.delivery import project_parent_relationships
from app.models.kind import Kind
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.user import User
from app.schemas.base_role import COLLABORATION_ROLE_ALIASES, ROLE_HIERARCHY, BaseRole

VALID_CLOUD_PROJECT_MEMBER_ROLES = (
    BaseRole.Owner.value,
    BaseRole.Maintainer.value,
    BaseRole.Developer.value,
    BaseRole.Viewer.value,
    BaseRole.Reporter.value,
)
LEGACY_COLLABORATION_ROLES = COLLABORATION_ROLE_ALIASES


def collaboration_role(role: str) -> str:
    """Interpret retained legacy grants without rewriting shared database rows."""
    return LEGACY_COLLABORATION_ROLES.get(role, role)


def effective_project_role(
    direct_role: str | None, inherited_role: str | None
) -> str | None:
    """Space administration is protected; direct roles override ordinary inheritance."""
    if inherited_role == BaseRole.Maintainer.value:
        return inherited_role
    return direct_role or inherited_role


def collaboration_role_expression():
    return case(
        LEGACY_COLLABORATION_ROLES, value=ResourceMember.role, else_=ResourceMember.role
    )


AUTHENTICATED_ENTITY_TYPE = "authenticated_users"
AUTHENTICATED_ENTITY_ID = "*"
ROLES_BY_PRIORITY = {
    priority: BaseRole(role) for role, priority in ROLE_HIERARCHY.items()
}


def user_memberships(user_id: int, resource_type: str) -> Select:
    return select(
        ResourceMember.resource_id, collaboration_role_expression().label("role")
    ).where(
        ResourceMember.resource_type == resource_type,
        ResourceMember.entity_type == "user",
        ResourceMember.entity_id == str(user_id),
        ResourceMember.status == MemberStatus.APPROVED.value,
        ResourceMember.role.in_(VALID_CLOUD_PROJECT_MEMBER_ROLES),
    )


def readable_workspace_ids(user_id: int) -> Select:
    members = user_memberships(user_id, ResourceType.WORKSPACE.value).subquery()
    return (
        select(Kind.id)
        .outerjoin(members, members.c.resource_id == Kind.id)
        .where(
            Kind.kind == "CollaborationWorkspace",
            Kind.is_active.is_(True),
            or_(Kind.user_id == user_id, members.c.resource_id.is_not(None)),
        )
    )


def workspace_project_ids(workspace_id: int) -> Select:
    return select(CloudProject.id).where(CloudProject.workspace_id == workspace_id)


def _membership_priorities(memberships: Select, *, project: bool = False) -> Subquery:
    grants = memberships.subquery()
    grant_id = (
        cast(grants.c.resource_id, String(64)) if project else grants.c.resource_id
    )
    return (
        select(
            grant_id.label("resource_id"),
            func.min(case(ROLE_HIERARCHY, value=grants.c.role)).label("priority"),
        )
        .group_by(grants.c.resource_id)
        .subquery()
    )


def project_access_query(
    db: Session, user_id: int, project_id: int | str | None = None
) -> Query:
    """Creators and public visitors are never implicit administrators."""
    direct_query = user_memberships(user_id, ResourceType.CLOUD_PROJECT.value)
    public_query = select(
        cast(ResourceMember.resource_id, String(64)).label("resource_id")
    ).where(
        ResourceMember.resource_type == ResourceType.CLOUD_PROJECT.value,
        ResourceMember.entity_type == AUTHENTICATED_ENTITY_TYPE,
        ResourceMember.entity_id == AUTHENTICATED_ENTITY_ID,
        ResourceMember.status == MemberStatus.APPROVED.value,
        ResourceMember.role.in_((BaseRole.Viewer.value, BaseRole.Developer.value)),
    )
    resource_id = int(project_id) if project_id is not None else None
    requested_id = str(project_id) if project_id is not None else None
    parents = project_parent_relationships(resource_id).subquery()
    if resource_id is not None:
        target = ResourceMember.resource_id == resource_id
        direct_query = direct_query.where(target)
        public_query = public_query.where(target)

    direct = _membership_priorities(direct_query, project=True)
    members = user_memberships(user_id, ResourceType.WORKSPACE.value).subquery()
    member_priority = case(ROLE_HIERARCHY, value=members.c.role)
    public = public_query.distinct().subquery()
    maintainer = ROLE_HIERARCHY[BaseRole.Maintainer.value]
    is_admin = or_(Kind.user_id == user_id, member_priority == maintainer)
    inherits = CloudProject.membership_mode == "inherit"
    if requested_id is not None:
        # Inherited access uses the requested Issue project's stored ID.
        # Direct and public grants use the canonical string of resource_id.
        matches_requested_id = CloudProject.id == requested_id
        is_admin = and_(is_admin, matches_requested_id)
        inherits = and_(inherits, matches_requested_id)
    priority = case(
        (is_admin, maintainer),
        else_=func.coalesce(
            direct.c.priority,
            case((inherits, member_priority)),
            case(
                (
                    public.c.resource_id.is_not(None),
                    ROLE_HIERARCHY[BaseRole.Viewer.value],
                )
            ),
        ),
    )
    # The joined expression is only valid in this SELECT. Refreshes use the
    # mapped containment expression without joining the authorization aliases.
    projection = Load(CloudProject).with_expression(
        CloudProject.workspace_id, parents.c.workspace_id
    )
    projection.propagate_to_loaders = False
    query = (
        db.query(CloudProject, priority.label("priority"))
        .options(projection)
        .join(parents, parents.c.project_id == cast(CloudProject.id, Integer))
        .join(Kind, Kind.id == parents.c.workspace_id)
        .outerjoin(members, members.c.resource_id == Kind.id)
        .outerjoin(direct, direct.c.resource_id == CloudProject.id)
        .outerjoin(public, public.c.resource_id == CloudProject.id)
        .filter(
            CloudProject.status == "active",
            Kind.kind == "CollaborationWorkspace",
            Kind.is_active.is_(True),
            priority.is_not(None),
            select(User.id)
            .where(User.id == user_id, User.is_active.is_(True))
            .exists(),
        )
    )
    if requested_id is not None:
        canonical_id = str(resource_id)
        if requested_id == canonical_id:
            query = query.filter(CloudProject.id == canonical_id)
        else:
            query = query.filter(CloudProject.id.in_((requested_id, canonical_id)))
    return query


def accessible_cloud_projects(db: Session, user_id: int) -> Query[CloudProject]:
    return project_access_query(db, user_id).with_entities(CloudProject)


def project_membership_rows(
    db: Session, project: CloudProject
) -> tuple[Kind | None, list[ResourceMember]]:
    """Load roster inputs once, including retained direct grant identities."""
    workspace = db.get(Kind, project.workspace_id) if project.workspace_id else None
    grants = (
        db.query(ResourceMember)
        .filter(
            ResourceMember.entity_type == "user",
            or_(
                and_(
                    ResourceMember.resource_type == ResourceType.CLOUD_PROJECT.value,
                    ResourceMember.resource_id == int(project.id),
                ),
                and_(
                    ResourceMember.resource_type == ResourceType.WORKSPACE.value,
                    ResourceMember.resource_id == project.workspace_id,
                ),
            ),
        )
        .all()
    )
    return workspace, grants


def project_grant_roles(grants: list[ResourceMember]) -> dict[tuple[str, str], str]:
    return {
        (grant.resource_type, grant.entity_id): collaboration_role(grant.role)
        for grant in grants
        if grant.entity_type == "user"
        and grant.status == MemberStatus.APPROVED.value
        and grant.role in VALID_CLOUD_PROJECT_MEMBER_ROLES
    }


def project_participant_roles(
    project: CloudProject,
    workspace: Kind | None,
    grants: list[ResourceMember],
    *,
    required_role: BaseRole = BaseRole.Viewer,
) -> dict[int, str]:
    """Apply roster policy to loaded relationships, excluding public visitors."""
    if (
        project.status != "active"
        or workspace is None
        or workspace.kind != "CollaborationWorkspace"
        or not workspace.is_active
    ):
        return {}
    granted_roles = project_grant_roles(grants)
    roles = {
        int(entity_id): role
        for (resource_type, entity_id), role in granted_roles.items()
        if resource_type == ResourceType.CLOUD_PROJECT.value and entity_id.isdecimal()
    }
    roles[int(workspace.user_id)] = BaseRole.Maintainer.value
    for (resource_type, entity_id), inherited_role in granted_roles.items():
        if (
            resource_type != ResourceType.WORKSPACE.value
            or not entity_id.isdecimal()
            or int(entity_id) == workspace.user_id
        ):
            continue
        if (
            project.membership_mode == "inherit"
            or inherited_role == BaseRole.Maintainer.value
        ):
            user_id = int(entity_id)
            roles[user_id] = effective_project_role(roles.get(user_id), inherited_role)
    return {
        user_id: role
        for user_id, role in roles.items()
        if ROLE_HIERARCHY[role]
        <= ROLE_HIERARCHY[collaboration_role(required_role.value)]
    }


def project_participant_ids(
    db: Session, project: CloudProject, *, required_role: BaseRole = BaseRole.Viewer
) -> set[int]:
    """Effective humans for rosters and assignments, excluding public visitors."""
    workspace, grants = project_membership_rows(db, project)
    roles = project_participant_roles(
        project, workspace, grants, required_role=required_role
    )
    return {
        user_id
        for (user_id,) in db.query(User.id).filter(
            User.id.in_(roles), User.is_active.is_(True)
        )
    }
