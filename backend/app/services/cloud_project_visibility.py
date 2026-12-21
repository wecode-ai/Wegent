# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Set-based relationship queries shared by collaboration authorization."""

from sqlalchemy import (
    Integer,
    LargeBinary,
    String,
    and_,
    case,
    cast,
    func,
    literal,
    or_,
    select,
    union_all,
)
from sqlalchemy.orm import Query, Session, with_expression
from sqlalchemy.sql import ColumnElement, Select
from sqlalchemy.sql.selectable import CTE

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


# MySQL's CHAR casts inherit the connection collation. Compare canonical
# project IDs as bytes across all UNION branches, keeping the indexed join bare.
_PROJECT_GRANT_ID = String(64).with_variant(LargeBinary(), "mysql", "mariadb")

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
    # Start each branch at its user index. An outer join with a cross-table OR
    # would inspect unrelated tenants' workspaces before checking membership.
    active = select(Kind.id).where(
        Kind.kind == "CollaborationWorkspace", Kind.is_active.is_(True)
    )
    owned = active.where(Kind.user_id == user_id)
    granted = active.join(members, members.c.resource_id == Kind.id).where(
        Kind.user_id != user_id
    )
    readable = union_all(owned, granted).subquery()
    return select(readable.c.id)


def resource_grant_key(
    db: Session, resource_id: ColumnElement[int]
) -> ColumnElement[str]:
    """Match the textual grant key without applying a function to its index."""
    key = cast(resource_id, String)
    if db.get_bind().dialect.name in {"mysql", "mariadb"}:
        # CAST AS CHAR inherits the connection collation, which can differ from
        # resource_members on databases upgraded to MySQL 8.
        key = key.collate(ResourceMember.__table__.dialect_options["mysql"]["collate"])
    return key


def readable_workspace_grant_ids(db: Session, user_id: int) -> Select:
    workspaces = readable_workspace_ids(user_id).subquery()
    return select(resource_grant_key(db, workspaces.c.id))


def workspace_project_ids(workspace_id: int) -> Select:
    return select(CloudProject.id).where(CloudProject.workspace_id == workspace_id)


def _inherited_project_grants(user_id: int, parents: CTE) -> Select:
    members = user_memberships(user_id, ResourceType.WORKSPACE.value).subquery()
    is_admin = or_(Kind.user_id == user_id, members.c.role == BaseRole.Maintainer.value)
    return (
        select(
            cast(CloudProject.id, _PROJECT_GRANT_ID).label("project_id"),
            case(
                (is_admin, ROLE_HIERARCHY[BaseRole.Maintainer.value]),
                else_=case(ROLE_HIERARCHY, value=members.c.role),
            ).label("priority"),
        )
        .join(parents, parents.c.project_id == cast(CloudProject.id, Integer))
        .join(Kind, Kind.id == parents.c.workspace_id)
        .outerjoin(members, members.c.resource_id == Kind.id)
        .where(
            Kind.kind == "CollaborationWorkspace",
            Kind.is_active.is_(True),
            or_(is_admin, members.c.resource_id.is_not(None)),
            or_(is_admin, CloudProject.membership_mode == "inherit"),
        )
    )


def project_access_query(
    db: Session,
    user_id: int,
    project_id: int | str | None = None,
    *,
    include_sources: bool = False,
) -> Query:
    """Creators and public visitors are never implicit administrators."""
    resource_id = int(project_id) if project_id is not None else None
    parents = project_parent_relationships(resource_id).cte()
    direct = user_memberships(
        user_id, ResourceType.CLOUD_PROJECT.value
    ).with_only_columns(
        cast(ResourceMember.resource_id, _PROJECT_GRANT_ID).label("project_id"),
        case(ROLE_HIERARCHY, value=collaboration_role_expression()).label("priority"),
    )
    public = select(
        cast(ResourceMember.resource_id, _PROJECT_GRANT_ID).label("project_id"),
        literal(ROLE_HIERARCHY[BaseRole.Viewer.value]).label("priority"),
    ).where(
        ResourceMember.resource_type == ResourceType.CLOUD_PROJECT.value,
        ResourceMember.entity_type == AUTHENTICATED_ENTITY_TYPE,
        ResourceMember.entity_id == AUTHENTICATED_ENTITY_ID,
        ResourceMember.status == MemberStatus.APPROVED.value,
        ResourceMember.role.in_((BaseRole.Viewer.value, BaseRole.Developer.value)),
    )
    inherited = _inherited_project_grants(user_id, parents)
    if project_id is not None:
        direct = direct.where(ResourceMember.resource_id == resource_id)
        inherited = inherited.where(CloudProject.id == str(project_id))
        public = public.where(ResourceMember.resource_id == resource_id)
    grants = union_all(
        direct.add_columns(literal(1).label("authority")),
        inherited.add_columns(
            case(
                (
                    inherited.selected_columns.priority
                    == ROLE_HIERARCHY[BaseRole.Maintainer.value],
                    0,
                ),
                else_=2,
            ).label("authority")
        ),
        public.add_columns(literal(3).label("authority")),
    ).subquery()
    priorities = [
        func.min(case((grants.c.authority == authority, grants.c.priority)))
        for authority in range(4)
    ]
    role_query = select(
        grants.c.project_id, func.coalesce(*priorities).label("priority")
    )
    if include_sources:
        admin, direct, inherited, _ = priorities
        role_query = role_query.add_columns(
            func.coalesce(admin, inherited).label("workspace_priority"),
            direct.label("direct_priority"),
        )
    roles = role_query.group_by(grants.c.project_id).subquery()
    query = (
        db.query(CloudProject, roles.c.priority)
        .join(roles, CloudProject.id == roles.c.project_id)
        .join(parents, parents.c.project_id == cast(CloudProject.id, Integer))
        .join(Kind, Kind.id == parents.c.workspace_id)
        .filter(
            CloudProject.status == "active",
            Kind.kind == "CollaborationWorkspace",
            Kind.is_active.is_(True),
            select(User.id)
            .where(User.id == user_id, User.is_active.is_(True))
            .exists(),
        )
    )
    if resource_id is not None and str(resource_id) == str(project_id):
        query = query.filter(CloudProject.id == str(resource_id))
    if include_sources:
        parent_id = with_expression(CloudProject.workspace_id, parents.c.workspace_id)
        # A later ORM refresh has its own SELECT without this query's parent join.
        parent_id.propagate_to_loaders = False
        return query.options(parent_id).add_columns(
            parents.c.workspace_id, roles.c.workspace_priority, roles.c.direct_priority
        )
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
