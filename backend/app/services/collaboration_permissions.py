"""Authoritative collaboration decisions and relationship provenance."""

from dataclasses import dataclass
from typing import Literal

from fastapi import HTTPException
from sqlalchemy import Integer, LargeBinary, and_, case, cast, func, or_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement

from app.models.cloud_project import CloudProject
from app.models.delivery import (
    ProjectChatAgent,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
)
from app.models.kind import Kind
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.schemas.base_role import BaseRole, has_permission
from app.services.cloud_project_visibility import (
    ROLES_BY_PRIORITY,
    VALID_CLOUD_PROJECT_MEMBER_ROLES,
    collaboration_role,
    project_access_query,
    project_grant_roles,
)
from app.services.workspaces.team_support import supported_team

Action = Literal["read", "manage", "edit", "comment", "assign", "execute", "transfer"]
ACTION_ROLES = {
    "read": BaseRole.Viewer,
    "manage": BaseRole.Maintainer,
    "edit": BaseRole.Developer,
    "comment": BaseRole.Developer,
    "assign": BaseRole.Developer,
    "execute": BaseRole.Developer,
    "transfer": BaseRole.Owner,
}
RESOURCE_USE_ROLES = ("Owner", "Maintainer", "Developer")


def project_team_grant_join(
    grant: type[ResourceMember],
    team_id: int | ColumnElement[int],
    workspace_id: str | ColumnElement[str],
    project_id: str,
) -> ColumnElement[bool]:
    """Match exactly one authority source per binding, including after revocation."""
    version = ProjectChatAgent.metadata_json["authorization_version"].as_integer()
    scoped = version == 3
    return and_(
        grant.resource_type == "Team",
        grant.resource_id == team_id,
        grant.entity_type == case((scoped, "project"), else_="workspace"),
        grant.entity_id == case((scoped, project_id), else_=workspace_id),
        or_(
            version.is_(None),
            version != 3,
            and_(
                cast(grant.resource_type, LargeBinary) == b"Team",
                cast(grant.entity_type, LargeBinary) == b"project",
                cast(grant.entity_id, LargeBinary) == str(project_id).encode(),
            ),
        ),
    )


def project_team_grant_valid(
    grant: type[ResourceMember], legacy_owner: ColumnElement[bool]
) -> ColumnElement[bool]:
    return or_(
        and_(
            cast(grant.status, LargeBinary) == b"approved",
            cast(grant.role, LargeBinary).in_(
                [role.encode() for role in RESOURCE_USE_ROLES]
            ),
        ),
        and_(
            grant.id.is_(None),
            ProjectChatAgent.metadata_json["authorization_version"]
            .as_string()
            .is_(None),
            legacy_owner,
        ),
    )


def project_agent_visible(agent: ProjectChatAgent, user_id: int) -> bool:
    return (agent.metadata_json or {}).get(
        "visibility"
    ) != "private" or agent.created_by_user_id == user_id


def require_project_agent_visibility(agent: ProjectChatAgent, user_id: int) -> None:
    if not project_agent_visible(agent, user_id):
        raise HTTPException(403, "Private Agent is not shared with this member")


@dataclass(frozen=True)
class PermissionDecision:
    allowed: bool
    role: BaseRole | None
    sources: tuple[dict, ...] = ()
    reason: str | None = None


def _membership(
    db: Session, kind: str, resource_id: int, user_id: int
) -> ResourceMember | None:
    return (
        db.query(ResourceMember)
        .filter_by(
            resource_type=kind,
            resource_id=resource_id,
            entity_type="user",
            entity_id=str(user_id),
            status="approved",
        )
        .filter(ResourceMember.role.in_(VALID_CLOUD_PROJECT_MEMBER_ROLES))
        .first()
    )


def _project_grant_sources(
    workspace_id: int | None, inherited: BaseRole | None, direct: BaseRole | None
) -> tuple[dict, ...]:
    sources = []
    if inherited:
        sources.append(
            {
                "type": "workspace",
                "workspace_id": str(workspace_id),
                "role": inherited.value,
            }
        )
    if direct:
        sources.append({"type": "direct", "role": direct.value})
    return tuple(sources)


class CollaborationPermissionService:
    def workspace_role(
        self, db: Session, workspace_id: int | None, user_id: int
    ) -> BaseRole | None:
        user = db.get(User, user_id)
        if user is None or not user.is_active:
            return None
        workspace = db.get(Kind, workspace_id) if workspace_id else None
        if (
            not workspace
            or workspace.kind != "CollaborationWorkspace"
            or not workspace.is_active
        ):
            return None
        if workspace.user_id == user_id:
            return BaseRole.Owner
        member = _membership(db, "Workspace", workspace_id, user_id)
        return BaseRole(collaboration_role(member.role)) if member else None

    def project_sources(
        self, db: Session, project: CloudProject, user_id: int
    ) -> tuple[dict, ...]:
        role = self.workspace_role(db, project.workspace_id, user_id)
        direct = _membership(db, "CloudProject", int(project.id), user_id)
        return self._project_sources(
            project, role, BaseRole(collaboration_role(direct.role)) if direct else None
        )

    def project_sources_many(
        self,
        project: CloudProject,
        users: list[User],
        *,
        workspace: Kind | None,
        grants: list[ResourceMember],
    ) -> dict[int, tuple[dict, ...]]:
        """Resolve provenance from the same relationships used by the roster."""
        roles = {
            key: BaseRole(role) for key, role in project_grant_roles(grants).items()
        }
        result = {}
        for user in users:
            user_id = user.id
            role = None
            if (
                user.is_active
                and workspace is not None
                and workspace.kind == "CollaborationWorkspace"
                and workspace.is_active
            ):
                role = (
                    BaseRole.Owner
                    if workspace.user_id == user_id
                    else roles.get(("Workspace", str(user_id)))
                )
            result[user_id] = self._project_sources(
                project, role, roles.get(("CloudProject", str(user_id)))
            )
        return result

    @staticmethod
    def _project_sources(
        project: CloudProject, role: BaseRole | None, direct: BaseRole | None
    ) -> tuple[dict, ...]:
        if role == BaseRole.Owner:
            role = BaseRole.Maintainer
        if project.membership_mode != "inherit" and role != BaseRole.Maintainer:
            role = None
        return _project_grant_sources(project.workspace_id, role, direct)

    def check(
        self,
        db: Session,
        user_id: int,
        action: Action,
        resource_id: int | str,
        *,
        scope: Literal["workspace", "project"] = "project",
    ) -> PermissionDecision:
        if scope != "workspace":
            decision, _ = self.check_project(db, user_id, action, resource_id)
            return decision
        required = ACTION_ROLES[action]
        role = self.workspace_role(db, int(resource_id), user_id)
        sources = (
            ({"type": "ownership" if role == BaseRole.Owner else "direct"},)
            if role
            else ()
        )
        allowed = role is not None and has_permission(role, required)
        return PermissionDecision(
            allowed, role, sources, None if allowed else "insufficient_permission"
        )

    def check_project(
        self,
        db: Session,
        user_id: int,
        action: Action,
        project_id: int | str,
        *,
        include_sources: bool = True,
    ) -> tuple[PermissionDecision, CloudProject | None]:
        """Return the project row from the same query that determines access."""
        required = ACTION_ROLES[action]
        if not str(project_id).isdecimal():
            return PermissionDecision(False, None, reason="not_accessible"), None
        result = project_access_query(
            db, user_id, project_id, include_sources=True
        ).first()
        if result is None:
            return PermissionDecision(False, None, reason="not_accessible"), None
        project, priority, workspace_id, inherited, direct = result
        role = ROLES_BY_PRIORITY[priority]
        sources = (
            _project_grant_sources(
                workspace_id,
                ROLES_BY_PRIORITY.get(inherited),
                ROLES_BY_PRIORITY.get(direct),
            )
            if include_sources
            else ()
        )
        if include_sources and not sources:
            sources = ({"type": "public", "role": BaseRole.Viewer.value},)
        allowed = has_permission(role, required)
        decision = PermissionDecision(
            allowed, role, sources, None if allowed else "insufficient_permission"
        )
        return decision, project

    def filter(self, db: Session, user_id: int):
        return project_access_query(db, user_id)

    def explain(
        self, db: Session, user_id: int, action: Action, resource_id: int | str
    ):
        return self.check(db, user_id, action, resource_id)

    def require_project_agent(
        self,
        db: Session,
        project_id: int | str,
        agent_id: str,
        *,
        user_id: int | None = None,
    ) -> ProjectChatAgent:
        agent, _ = self.resolve_project_agent(db, project_id, agent_id, user_id=user_id)
        return agent

    def resolve_project_agent(
        self,
        db: Session,
        project_id: int | str,
        agent_id: str,
        *,
        user_id: int | None = None,
    ) -> tuple[ProjectChatAgent, Kind | None]:
        """Keep revocation and readiness checks on the same authorized binding."""
        agent = db.get(ProjectChatAgent, agent_id)
        if (
            agent is None
            or str(agent.cloud_project_id) != str(project_id)
            or agent.status != "active"
            or not loop_datetime_value_is_unset(agent.deleted_at)
        ):
            raise HTTPException(422, "Agent is not enabled in this project")
        if user_id is not None:
            require_project_agent_visibility(agent, user_id)
        team_id = (agent.metadata_json or {}).get("wegent_team_id")
        if team_id:
            return agent, self.require_project_team(
                db, project_id, int(team_id), binding_id=agent.id
            )
        project = db.get(CloudProject, str(project_id))
        parent = db.get(Kind, project.workspace_id) if project else None
        if (
            project is None
            or project.status != "active"
            or parent is None
            or parent.kind != "CollaborationWorkspace"
            or not parent.is_active
        ):
            raise HTTPException(404, "Project not found")
        grant = (
            db.query(ResourceMember)
            .filter_by(
                resource_type="Workspace",
                resource_id=project.workspace_id,
                entity_type="project_agent",
                entity_id=agent.id,
            )
            .first()
        )
        if grant is None and not (agent.metadata_json or {}).get(
            "authorization_version"
        ):
            # Legacy inline definitions were explicitly installed in this
            # project. Their existing space/project grant is the source;
            # new definitions use independently revocable resource grants.
            return agent, None
        if (
            grant is None
            or grant.status != "approved"
            or grant.role not in RESOURCE_USE_ROLES
        ):
            raise HTTPException(
                422, "Agent resource authorization is revoked or unavailable"
            )
        return agent, None

    def share_project_agent(
        self, db: Session, project: CloudProject, agent: ProjectChatAgent, user_id: int
    ) -> None:
        grant = (
            db.query(ResourceMember)
            .filter_by(
                resource_type="Workspace",
                resource_id=project.workspace_id,
                entity_type="project_agent",
                entity_id=agent.id,
            )
            .first()
        )
        if (
            grant is not None
            and grant.status == "approved"
            and grant.role in RESOURCE_USE_ROLES
        ):
            return
        # Inline definitions belong only to this project. Authorizing one does
        # not expose the parent catalog or publish a reusable Team definition.
        if not self.check(db, user_id, "manage", project.id).allowed:
            raise HTTPException(
                403, "Project administration is required to authorize this Agent"
            )
        if agent.created_by_user_id != user_id:
            raise HTTPException(403, "Only the definition owner can share this Agent")
        if grant is None:
            db.add(
                ResourceMember.create(
                    resource_type="Workspace",
                    resource_id=project.workspace_id,
                    entity_type="project_agent",
                    entity_id=agent.id,
                    role="Developer",
                    status="approved",
                    invited_by_user_id=user_id,
                )
            )
        else:
            grant.status = "approved"
            grant.role = "Developer"
        db.flush()

    def issue_resource_project(
        self, db: Session, project_id: str, user_id: int
    ) -> CloudProject | None:
        """Validate the project and its parent before resolving Issue resources."""
        access, project = self.check_project(
            db, user_id, "execute", project_id, include_sources=False
        )
        if (
            not access.allowed
            or not project
            or project.status != "active"
            or not project.workspace_id
        ):
            return None
        parent = db.get(Kind, project.workspace_id)
        if (
            not parent
            or parent.kind != "CollaborationWorkspace"
            or not parent.is_active
        ):
            return None
        return project

    def project_issue_teams(
        self, db: Session, project_id: str, user_id: int
    ) -> set[int]:
        """Resolve the caller's visible Team bindings in one project-scoped read."""
        project = self.issue_resource_project(db, project_id, user_id)
        if not project:
            return set()
        config = ProjectChatAgent.metadata_json
        team_id = cast(config["wegent_team_id"].as_string(), Integer)
        return set(
            db.scalars(
                select(team_id)
                .select_from(ProjectChatAgent)
                .join(Kind, Kind.id == team_id)
                .outerjoin(
                    ResourceMember,
                    project_team_grant_join(
                        ResourceMember,
                        team_id,
                        str(project.workspace_id),
                        str(project.id),
                    ),
                )
                .where(
                    ProjectChatAgent.cloud_project_id == project.id,
                    ProjectChatAgent.status == "active",
                    loop_datetime_is_unset(ProjectChatAgent.deleted_at),
                    Kind.kind == "Team",
                    supported_team(db),
                    Kind.is_active.is_(True),
                    or_(
                        config["visibility"].as_string().is_(None),
                        config["visibility"].as_string() != "private",
                        ProjectChatAgent.created_by_user_id == user_id,
                    ),
                    project_team_grant_valid(
                        ResourceMember, ProjectChatAgent.created_by_user_id == user_id
                    ),
                )
            )
        )

    def require_project_team(
        self,
        db: Session,
        project_id: int | str,
        team_id: int,
        *,
        require_binding: bool = True,
        binding_id: str | None = None,
    ) -> Kind:
        project = db.get(CloudProject, str(project_id))
        if project is None or project.status != "active" or not project.workspace_id:
            raise HTTPException(404, "Project not found")
        parent = db.get(Kind, project.workspace_id)
        if (
            parent is None
            or parent.kind != "CollaborationWorkspace"
            or not parent.is_active
        ):
            raise HTTPException(404, "Project not found")
        team = db.scalar(
            select(Kind).where(
                Kind.id == team_id,
                Kind.kind == "Team",
                Kind.is_active.is_(True),
                supported_team(db),
            )
        )
        unavailable = "Agent resource authorization is revoked or unavailable"
        if team is None:
            raise HTTPException(422, unavailable)
        if not require_binding:
            # The legacy writer creates v2 bindings. It may never reuse a
            # project grant to install an Agent into the workspace.
            grant = (
                db.query(ResourceMember)
                .filter_by(
                    resource_type="Team",
                    resource_id=team_id,
                    entity_type="workspace",
                    entity_id=str(project.workspace_id),
                )
                .first()
            )
            if grant is not None:
                if grant.status != "approved" or grant.role not in RESOURCE_USE_ROLES:
                    raise HTTPException(422, unavailable)
                return team
        agent = ProjectChatAgent
        eligible = project_team_grant_valid(
            ResourceMember,
            or_(team.user_id == 0, agent.created_by_user_id == team.user_id),
        )
        query = (
            select(func.max(case((eligible, 1), else_=0)))
            .select_from(agent)
            .outerjoin(
                ResourceMember,
                project_team_grant_join(
                    ResourceMember, team_id, str(project.workspace_id), str(project.id)
                ),
            )
            .where(
                agent.cloud_project_id == str(project_id),
                agent.status == "active",
                loop_datetime_is_unset(agent.deleted_at),
                cast(agent.metadata_json["wegent_team_id"].as_string(), Integer)
                == team_id,
            )
        )
        if binding_id is not None:
            query = query.where(agent.id == binding_id)
        if not require_binding:
            query = query.where(
                agent.metadata_json["authorization_version"].as_string().is_(None)
            )
        valid = db.scalar(query)
        if not valid:
            if valid is None and require_binding:
                raise HTTPException(422, "Agent is not enabled in this project")
            raise HTTPException(422, unavailable)
        return team

    def require_project_group(
        self, db: Session, project_id: int | str, group_id: str
    ) -> Kind:
        project = db.get(CloudProject, str(project_id))
        group = db.get(Kind, int(group_id)) if group_id.isdecimal() else None
        if (
            project is None
            or group is None
            or group.kind != "CollaborationGroup"
            or not group.is_active
        ):
            raise HTTPException(422, "Collaboration group is unavailable")
        project_grant = (
            db.query(ResourceMember.id)
            .filter_by(
                resource_type="CollaborationGroup",
                resource_id=group.id,
                entity_type="project",
                entity_id=str(project.id),
                status="approved",
            )
            .filter(ResourceMember.role.in_(RESOURCE_USE_ROLES))
            .first()
        )
        if project_grant is None:
            raise HTTPException(
                422, "Collaboration group is not enabled in this project"
            )
        if group.namespace != f"projects/{project.id}":
            grant = (
                db.query(ResourceMember.id)
                .filter_by(
                    resource_type="CollaborationGroup",
                    resource_id=group.id,
                    entity_type="workspace",
                    entity_id=str(project.workspace_id),
                    status="approved",
                )
                .filter(ResourceMember.role.in_(RESOURCE_USE_ROLES))
                .first()
            )
            if grant is None or group.namespace != f"workspaces/{project.workspace_id}":
                raise HTTPException(
                    422, "Collaboration group resource authorization is revoked"
                )
        document = group.json or {}
        if (document.get("status") or {}).get("state") == "binding_required":
            raise HTTPException(422, "Personal team project bindings require review")
        source = (document.get("metadata") or {}).get("personalTeamSource")
        if source:
            expected = {
                row["id"]: str(row["teamId"]) for row in source["agents"].values()
            }
            agents = (
                db.query(ProjectChatAgent)
                .filter(
                    ProjectChatAgent.cloud_project_id == str(project_id),
                    ProjectChatAgent.id.in_(expected),
                    ProjectChatAgent.status == "active",
                )
                .all()
            )
            current = {}
            for agent in agents:
                if loop_datetime_value_is_unset(agent.deleted_at):
                    config = agent.metadata_json or {}
                    key = (
                        "wegent_team_id"
                        if config.get("runtime") == "wegent"
                        else "teamRef"
                    )
                    current[agent.id] = str(config.get(key))
            if current != expected:
                raise HTTPException(422, "Personal team project Agent binding changed")
        return group


collaboration_permission_service = CollaborationPermissionService()
