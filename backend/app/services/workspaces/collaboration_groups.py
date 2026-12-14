# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Reusable human and Agent collaboration groups owned by Workspaces or Projects."""

from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import String, and_, cast, literal, or_, select
from sqlalchemy.orm import Session

from app.models.delivery import CloudProject, ProjectChatAgent
from app.models.kind import Kind
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.schemas.base_role import BaseRole
from app.schemas.workspace import (
    CollaborationGroupCreate,
    CollaborationGroupMember,
    CollaborationGroupStage,
    CollaborationGroupUpdate,
)
from app.services.cloud_project_visibility import readable_workspace_ids
from app.services.collaboration_permissions import (
    RESOURCE_USE_ROLES,
    collaboration_permission_service,
)
from app.services.workspaces.access import require_workspace_role
from app.services.workspaces.storage import (
    ensure_resource_grant,
    workspace_id_for_project,
)
from shared.telemetry.decorators import trace_sync

COLLABORATION_GROUP_KIND = ResourceType.COLLABORATION_GROUP.value


class WorkspaceCollaborationGroupService:
    """Manage reusable collaboration groups without a dedicated table."""

    def list_collaboration_groups(
        self, db: Session, workspace_id: int, user_id: int
    ) -> list[dict[str, object]]:
        require_workspace_role(db, workspace_id, user_id)
        rows = (
            db.query(Kind)
            .join(ResourceMember, Kind.id == ResourceMember.resource_id)
            .filter(
                ResourceMember.resource_type == COLLABORATION_GROUP_KIND,
                ResourceMember.entity_type == "workspace",
                ResourceMember.entity_id == str(workspace_id),
                ResourceMember.status == MemberStatus.APPROVED.value,
                Kind.kind == COLLABORATION_GROUP_KIND,
                Kind.is_active.is_(True),
            )
            .order_by(Kind.name, Kind.id)
        )
        return [
            _group_values(workspace_id, "workspace", workspace_id, group)
            for group in rows
        ]

    @trace_sync("workspace.issue_groups", tracer_name="backend")
    def list_issue_groups(
        self, db: Session, user_id: int, project_id: str | None, group_id: int | None
    ) -> list[dict[str, object]]:
        """Read directory entries or a single roster under the same current grants."""
        workspace_id = None
        if project_id is None:
            readable = readable_workspace_ids(user_id).subquery()
            scope = and_(
                ResourceMember.entity_type == "workspace",
                ResourceMember.entity_id.in_(select(cast(readable.c.id, String))),
            )
        else:
            permissions = collaboration_permission_service
            project = permissions.issue_resource_project(db, project_id, user_id)
            if not project:
                return []
            workspace_id = project.workspace_id
            scope = and_(
                ResourceMember.entity_type == "project",
                ResourceMember.entity_id == str(project.id),
                Kind.namespace == f"projects/{project.id}",
            )
            if permissions.workspace_role(db, workspace_id, user_id):
                scope = or_(
                    scope,
                    and_(
                        ResourceMember.entity_type == "workspace",
                        ResourceMember.entity_id == str(workspace_id),
                        Kind.namespace == f"workspaces/{workspace_id}",
                    ),
                )
        spec = Kind.json["spec"]
        query = (
            select(
                ResourceMember.entity_id,
                Kind.id,
                Kind.name,
                spec["leader"],
                spec["members"] if group_id is not None else literal(None),
            )
            .join(ResourceMember, Kind.id == ResourceMember.resource_id)
            .where(
                scope,
                ResourceMember.resource_type == COLLABORATION_GROUP_KIND,
                ResourceMember.status == MemberStatus.APPROVED.value,
                ResourceMember.role.in_(RESOURCE_USE_ROLES),
                Kind.kind == COLLABORATION_GROUP_KIND,
                Kind.is_active.is_(True),
            )
        )
        if group_id is not None:
            query = query.where(Kind.id == group_id)
        else:
            query = query.order_by(Kind.name, Kind.id)
        return [
            {
                "id": resource_id,
                "workspace_id": workspace_id or int(owner),
                "name": name,
                "leader": leader,
                **({"members": members or []} if group_id is not None else {}),
            }
            for owner, resource_id, name, leader, members in db.execute(query)
        ]

    def create_collaboration_group(
        self,
        db: Session,
        workspace_id: int,
        user_id: int,
        values: CollaborationGroupCreate,
    ) -> dict[str, object]:
        require_workspace_role(db, workspace_id, user_id, BaseRole.Developer)
        self._validate_name_available(
            db,
            owner_type="workspace",
            owner_id=workspace_id,
            name=values.name,
        )
        self._validate_members(
            db,
            workspace_id=workspace_id,
            owner_type="workspace",
            owner_id=workspace_id,
            leader=values.leader,
            members=values.members,
            stages=values.stages,
        )
        group = Kind(
            user_id=user_id,
            kind=COLLABORATION_GROUP_KIND,
            name=values.name,
            namespace=f"workspaces/{workspace_id}",
            json=_group_payload(values),
            is_active=True,
        )
        db.add(group)
        db.flush()
        ensure_resource_grant(
            db,
            workspace_id=workspace_id,
            resource_type=COLLABORATION_GROUP_KIND,
            resource_id=int(group.id),
            added_by_user_id=user_id,
            role=BaseRole.Developer,
        )
        db.commit()
        db.refresh(group)
        return _group_values(workspace_id, "workspace", workspace_id, group)

    def update_collaboration_group(
        self,
        db: Session,
        workspace_id: int,
        group_id: int,
        user_id: int,
        values: CollaborationGroupUpdate,
    ) -> dict[str, object]:
        require_workspace_role(db, workspace_id, user_id, BaseRole.Developer)
        group = self._get_group(db, workspace_id, group_id)
        result = self._update_owned_group(
            db,
            workspace_id=workspace_id,
            owner_type="workspace",
            owner_id=workspace_id,
            group=group,
            values=values,
        )
        _commit_group_authorization_change(db, workspace_id)
        db.refresh(group)
        return result

    def remove_collaboration_group(
        self,
        db: Session,
        workspace_id: int,
        group_id: int,
        user_id: int,
    ) -> None:
        require_workspace_role(db, workspace_id, user_id, BaseRole.Developer)
        group = self._get_group(db, workspace_id, group_id)
        group.is_active = False
        grants = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == COLLABORATION_GROUP_KIND,
                ResourceMember.resource_id == group_id,
            )
            .all()
        )
        for grant in grants:
            db.delete(grant)
        from app.services.collaboration_revocation import (
            revoke_unauthorized_project_work,
        )
        from app.services.loop_item_executions.cancellation import (
            request_execution_cancellations,
        )
        from app.services.workspaces.storage import project_ids_for_workspace

        db.flush()
        pending = [
            run
            for project_id in project_ids_for_workspace(db, workspace_id)
            for run in revoke_unauthorized_project_work(db, project_id)
        ]
        db.commit()
        request_execution_cancellations(pending)

    def list_project_collaboration_groups(
        self, db: Session, project_id: int, user_id: int
    ) -> list[dict[str, object]]:
        from app.services.cloud_projects.access import require_cloud_project_role

        require_cloud_project_role(db, project_id, user_id)
        workspace_id = self._require_project_workspace(db, project_id)
        rows = (
            db.query(Kind)
            .join(
                ResourceMember,
                (ResourceMember.resource_id == Kind.id)
                & (ResourceMember.resource_type == COLLABORATION_GROUP_KIND),
            )
            .filter(
                Kind.kind == COLLABORATION_GROUP_KIND,
                Kind.is_active.is_(True),
                ResourceMember.entity_type == "project",
                ResourceMember.entity_id == str(project_id),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .order_by(Kind.name, Kind.id)
            .all()
        )
        return [
            _group_values(
                workspace_id,
                *_group_owner(group, project_id=project_id),
                group,
            )
            for group in rows
        ]

    def create_project_collaboration_group(
        self,
        db: Session,
        project_id: int,
        user_id: int,
        values: CollaborationGroupCreate,
    ) -> dict[str, object]:
        from app.services.cloud_projects.access import require_cloud_project_role

        require_cloud_project_role(db, project_id, user_id, BaseRole.Maintainer)
        self._lock_project_for_group_mutation(db, project_id)
        workspace_id = self._require_project_workspace(db, project_id)
        self._validate_name_available(
            db,
            owner_type="project",
            owner_id=project_id,
            name=values.name,
        )
        self._validate_members(
            db,
            workspace_id=workspace_id,
            owner_type="project",
            owner_id=project_id,
            leader=values.leader,
            members=values.members,
            stages=values.stages,
        )
        group = Kind(
            user_id=user_id,
            kind=COLLABORATION_GROUP_KIND,
            name=values.name,
            namespace=f"projects/{project_id}",
            json=_group_payload(values),
            is_active=True,
        )
        db.add(group)
        db.flush()
        db.add(
            ResourceMember.create(
                resource_type=COLLABORATION_GROUP_KIND,
                resource_id=int(group.id),
                entity_type="project",
                entity_id=str(project_id),
                role=BaseRole.Developer.value,
                status=MemberStatus.APPROVED.value,
                invited_by_user_id=user_id,
            )
        )
        db.commit()
        db.refresh(group)
        return _group_values(workspace_id, "project", project_id, group)

    def add_project_collaboration_group(
        self,
        db: Session,
        project_id: int,
        group_id: int,
        user_id: int,
    ) -> dict[str, object]:
        from app.services.cloud_projects.access import require_cloud_project_role

        require_cloud_project_role(db, project_id, user_id, BaseRole.Maintainer)
        self._lock_project_for_group_mutation(db, project_id)
        workspace_id = self._require_project_workspace(db, project_id)
        group = self._get_group(db, workspace_id, group_id)
        existing = self._project_group_grant(db, project_id, group_id)
        if existing is not None:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Collaboration group is already added to this Project",
            )
        db.add(
            ResourceMember.create(
                resource_type=COLLABORATION_GROUP_KIND,
                resource_id=group_id,
                entity_type="project",
                entity_id=str(project_id),
                role=BaseRole.Developer.value,
                status=MemberStatus.APPROVED.value,
                invited_by_user_id=user_id,
            )
        )
        db.commit()
        return _group_values(workspace_id, "workspace", workspace_id, group)

    def update_project_collaboration_group(
        self,
        db: Session,
        project_id: int,
        group_id: int,
        user_id: int,
        values: CollaborationGroupUpdate,
    ) -> dict[str, object]:
        from app.services.cloud_projects.access import require_cloud_project_role

        require_cloud_project_role(db, project_id, user_id, BaseRole.Maintainer)
        self._lock_project_for_group_mutation(db, project_id)
        workspace_id = self._require_project_workspace(db, project_id)
        group = self._get_project_owned_group(db, project_id, group_id)
        result = self._update_owned_group(
            db,
            workspace_id=workspace_id,
            owner_type="project",
            owner_id=project_id,
            group=group,
            values=values,
        )
        _commit_group_authorization_change(db, workspace_id, project_id=project_id)
        db.refresh(group)
        return result

    def remove_project_collaboration_group(
        self,
        db: Session,
        project_id: int,
        group_id: int,
        user_id: int,
    ) -> None:
        from app.services.cloud_projects.access import require_cloud_project_role

        require_cloud_project_role(db, project_id, user_id, BaseRole.Maintainer)
        self._lock_project_for_group_mutation(db, project_id)
        grant = self._project_group_grant(db, project_id, group_id)
        if grant is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND,
                "Project collaboration group not found",
            )
        group = db.get(Kind, group_id)
        if group is not None and group.namespace == f"projects/{project_id}":
            group.is_active = False
            grants = (
                db.query(ResourceMember)
                .filter(
                    ResourceMember.resource_type == COLLABORATION_GROUP_KIND,
                    ResourceMember.resource_id == group_id,
                )
                .all()
            )
            for resource_grant in grants:
                db.delete(resource_grant)
            source = (group.json.get("metadata") or {}).get("personalTeamSource")
            if source and source.get("publicationId"):
                db.query(ResourceMember).filter_by(
                    resource_type="PersonalTeamProjectBinding",
                    resource_id=source["publicationId"],
                    entity_type="collaboration_group",
                    entity_id=str(group_id),
                ).delete(synchronize_session=False)
        else:
            db.delete(grant)
        from app.services.collaboration_revocation import (
            revoke_unauthorized_project_work,
        )
        from app.services.loop_item_executions.cancellation import (
            request_execution_cancellations,
        )

        db.flush()
        pending = revoke_unauthorized_project_work(db, project_id)
        db.commit()
        request_execution_cancellations(pending)

    @staticmethod
    def _lock_project_for_group_mutation(db: Session, project_id: int) -> None:
        """Serialize group references with project Agent removal."""
        project = (
            db.query(CloudProject)
            .filter(CloudProject.id == str(project_id))
            .populate_existing()
            .with_for_update()
            .first()
        )
        if project is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Project not found")

    @staticmethod
    def _require_project_workspace(db: Session, project_id: int) -> int:
        workspace_id = workspace_id_for_project(db, project_id)
        if workspace_id is None:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Project is not attached to a Workspace",
            )
        return workspace_id

    @staticmethod
    def _project_group_grant(
        db: Session, project_id: int, group_id: int
    ) -> ResourceMember | None:
        return (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == COLLABORATION_GROUP_KIND,
                ResourceMember.resource_id == group_id,
                ResourceMember.entity_type == "project",
                ResourceMember.entity_id == str(project_id),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .first()
        )

    def _get_project_owned_group(
        self, db: Session, project_id: int, group_id: int
    ) -> Kind:
        row = (
            db.query(Kind)
            .join(
                ResourceMember,
                (ResourceMember.resource_id == Kind.id)
                & (ResourceMember.resource_type == COLLABORATION_GROUP_KIND),
            )
            .filter(
                Kind.id == group_id,
                Kind.kind == COLLABORATION_GROUP_KIND,
                Kind.namespace == f"projects/{project_id}",
                Kind.is_active.is_(True),
                ResourceMember.entity_type == "project",
                ResourceMember.entity_id == str(project_id),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .with_for_update()
            .first()
        )
        if row is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND,
                "Project-owned collaboration group not found",
            )
        return row

    def _get_group(self, db: Session, workspace_id: int, group_id: int) -> Kind:
        row = (
            db.query(Kind)
            .join(
                ResourceMember,
                (ResourceMember.resource_id == Kind.id)
                & (ResourceMember.resource_type == COLLABORATION_GROUP_KIND),
            )
            .filter(
                Kind.id == group_id,
                Kind.kind == COLLABORATION_GROUP_KIND,
                Kind.is_active.is_(True),
                ResourceMember.entity_type == "workspace",
                ResourceMember.entity_id == str(workspace_id),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .first()
        )
        if row is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, "Collaboration group not found"
            )
        return row

    def _validate_name_available(
        self,
        db: Session,
        *,
        owner_type: str,
        owner_id: int,
        name: str,
        exclude_id: int | None = None,
    ) -> None:
        query = (
            db.query(Kind.id)
            .join(
                ResourceMember,
                (ResourceMember.resource_id == Kind.id)
                & (ResourceMember.resource_type == COLLABORATION_GROUP_KIND),
            )
            .filter(
                Kind.kind == COLLABORATION_GROUP_KIND,
                Kind.name == name,
                Kind.is_active.is_(True),
                ResourceMember.entity_type == owner_type,
                ResourceMember.entity_id == str(owner_id),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
        )
        if exclude_id is not None:
            query = query.filter(Kind.id != exclude_id)
        if query.first() is not None:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Collaboration group name already exists in this owner scope",
            )

    def _update_owned_group(
        self,
        db: Session,
        *,
        workspace_id: int,
        owner_type: str,
        owner_id: int,
        group: Kind,
        values: CollaborationGroupUpdate,
    ) -> dict[str, object]:
        current = _group_values(
            workspace_id,
            owner_type,
            owner_id,
            group,
        )
        if current["version"] != values.version:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Collaboration group was updated by another request",
            )
        name = values.name if values.name is not None else str(current["name"])
        if name != group.name:
            self._validate_name_available(
                db,
                owner_type=owner_type,
                owner_id=owner_id,
                name=name,
                exclude_id=int(group.id),
            )
        leader = (
            values.leader
            if values.leader is not None
            else CollaborationGroupMember.model_validate(current["leader"])
        )
        members = values.members or [
            CollaborationGroupMember.model_validate(member)
            for member in current["members"]
        ]
        stages = (
            values.stages
            if values.stages is not None
            else [
                CollaborationGroupStage.model_validate(stage)
                for stage in current["stages"]
            ]
        )
        source = (group.json.get("metadata") or {}).get("personalTeamSource")
        source_managed = current["personal_team_managed"]
        if source_managed and (
            name != current["name"]
            or (
                values.leader is not None
                and leader != CollaborationGroupMember.model_validate(current["leader"])
            )
            or (
                values.members is not None
                and members
                != [
                    CollaborationGroupMember.model_validate(member)
                    for member in current["members"]
                ]
            )
        ):
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Update the personal team or its project Agent bindings to change the roster",
            )
        if not source_managed or (
            values.stages is not None
            and stages
            != [
                CollaborationGroupStage.model_validate(stage)
                for stage in current["stages"]
            ]
        ):
            self._validate_members(
                db,
                workspace_id=workspace_id,
                owner_type=owner_type,
                owner_id=owner_id,
                leader=leader,
                members=members,
                stages=stages,
            )
        group.name = name
        document = _group_payload(
            CollaborationGroupCreate(
                name=name,
                description=(
                    values.description
                    if values.description is not None
                    else str(current["description"])
                ),
                instructions=(
                    values.instructions
                    if values.instructions is not None
                    else str(current["instructions"])
                ),
                leader=leader,
                members=members,
                coordination_mode=(
                    values.coordination_mode
                    if values.coordination_mode is not None
                    else str(current["coordination_mode"])
                ),
                stages=stages,
                execution_requirements=(
                    values.execution_requirements
                    if values.execution_requirements is not None
                    else current["execution_requirements"]
                ),
            ),
            version=values.version + 1,
        )
        if source_managed:
            document["metadata"]["personalTeamSource"] = source
            document["status"] = {
                **(group.json.get("status") or {}),
                "version": values.version + 1,
            }
        group.json = document
        db.flush()
        db.refresh(group)
        return _group_values(
            workspace_id,
            owner_type,
            owner_id,
            group,
        )

    def _validate_members(
        self,
        db: Session,
        *,
        workspace_id: int,
        owner_type: str,
        owner_id: int,
        leader: CollaborationGroupMember,
        members: list[CollaborationGroupMember],
        stages: list[CollaborationGroupStage],
    ) -> None:
        identities = {(member.kind, member.id) for member in members}
        if len(identities) != len(members):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Collaboration group members must be unique",
            )
        if (leader.kind, leader.id) not in identities:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Leader must be a member of the collaboration group",
            )
        if any(
            stage.assignee is not None
            and (stage.assignee.kind, stage.assignee.id) not in identities
            for stage in stages
        ):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Collaboration group stage assignee must be a group member",
            )
        if any(
            stage.assignee is not None
            and (stage.assignee.kind, stage.assignee.id) == (leader.kind, leader.id)
            for stage in stages
        ):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Collaboration group leader cannot execute a stage",
            )
        for member_kind, member_id in identities:
            available = (
                self._agent_is_available(
                    db,
                    workspace_id=workspace_id,
                    owner_type=owner_type,
                    owner_id=owner_id,
                    agent_id=member_id,
                )
                if member_kind == "agent"
                else self._human_is_available(
                    db,
                    workspace_id=workspace_id,
                    owner_type=owner_type,
                    owner_id=owner_id,
                    user_id=int(member_id),
                )
            )
            if not available:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    f"{member_kind.capitalize()} is not available in this "
                    f"{owner_type.capitalize()}",
                )

    @staticmethod
    def _human_is_available(
        db: Session,
        *,
        workspace_id: int,
        owner_type: str,
        owner_id: int,
        user_id: int,
    ) -> bool:
        if owner_type == "project":
            from app.services.cloud_project_visibility import project_participant_ids

            project = db.get(CloudProject, str(owner_id))
            return project is not None and user_id in project_participant_ids(
                db, project, required_role=BaseRole.Developer
            )
        from app.services.collaboration_permissions import (
            collaboration_permission_service,
        )

        return collaboration_permission_service.check(
            db, user_id, "execute", workspace_id, scope="workspace"
        ).allowed

    @staticmethod
    def _agent_is_available(
        db: Session,
        *,
        workspace_id: int,
        owner_type: str,
        owner_id: int,
        agent_id: str,
    ) -> bool:
        if agent_id.isdigit():
            workspace_grant = (
                db.query(ResourceMember.id)
                .filter(
                    ResourceMember.resource_type == ResourceType.TEAM.value,
                    ResourceMember.resource_id == int(agent_id),
                    ResourceMember.entity_type == "workspace",
                    ResourceMember.entity_id == str(workspace_id),
                    ResourceMember.status == MemberStatus.APPROVED.value,
                )
                .first()
            )
            if workspace_grant is not None:
                return True
        if owner_type != "project":
            return False
        project_agents = (
            db.query(ProjectChatAgent)
            .filter(
                ProjectChatAgent.cloud_project_id == str(owner_id),
                ProjectChatAgent.status == "active",
            )
            .populate_existing()
            .with_for_update()
            .all()
        )
        return any(
            str(agent.id) == agent_id
            or (
                agent_id.isdigit()
                and isinstance(agent.metadata_json, dict)
                and agent.metadata_json.get("wegent_team_id") == int(agent_id)
            )
            for agent in project_agents
        )


def _group_payload(
    values: CollaborationGroupCreate, *, version: int = 1
) -> dict[str, Any]:
    return {
        "apiVersion": "agent.wecode.io/v1",
        "kind": COLLABORATION_GROUP_KIND,
        "metadata": {"name": values.name},
        "spec": {
            "description": values.description,
            "instructions": values.instructions,
            "leader": values.leader.model_dump(mode="json"),
            "members": [member.model_dump(mode="json") for member in values.members],
            "coordinationMode": values.coordination_mode,
            "stages": [stage.model_dump(mode="json") for stage in values.stages],
            "executionRequirements": values.execution_requirements.model_dump(
                mode="json"
            ),
        },
        "status": {"state": "active", "version": version},
    }


def _group_owner(group: Kind, *, project_id: int) -> tuple[str, int]:
    if group.namespace == f"projects/{project_id}":
        return "project", project_id
    if group.namespace.startswith("workspaces/"):
        return "workspace", int(group.namespace.removeprefix("workspaces/"))
    raise HTTPException(
        status.HTTP_409_CONFLICT,
        "Collaboration group has an invalid owner namespace",
    )


def _group_values(
    workspace_id: int,
    owner_type: str,
    owner_id: int,
    group: Kind,
) -> dict[str, object]:
    payload = group.json if isinstance(group.json, dict) else {}
    spec = payload.get("spec")
    spec = spec if isinstance(spec, dict) else {}
    status_value = payload.get("status")
    status_value = status_value if isinstance(status_value, dict) else {}
    raw_members = spec.get("members")
    members = raw_members if isinstance(raw_members, list) else []
    raw_stages = spec.get("stages")
    stages = raw_stages if isinstance(raw_stages, list) else []
    raw_execution_requirements = spec.get("executionRequirements")
    execution_requirements = (
        raw_execution_requirements
        if isinstance(raw_execution_requirements, dict)
        else {"required_tags": []}
    )
    return {
        "id": group.id,
        "workspace_id": workspace_id,
        "owner_type": owner_type,
        "owner_id": owner_id,
        "binding_required": status_value.get("state") == "binding_required",
        "personal_team_managed": isinstance(
            (payload.get("metadata") or {}).get("personalTeamSource"), dict
        ),
        "name": group.name,
        "description": str(spec.get("description") or ""),
        "instructions": str(spec.get("instructions") or ""),
        "leader": spec.get("leader") if isinstance(spec.get("leader"), dict) else {},
        "members": members,
        "coordination_mode": str(spec.get("coordinationMode") or "manager"),
        "stages": stages,
        "execution_requirements": execution_requirements,
        "version": int(status_value.get("version") or 1),
        "created_by_user_id": group.user_id,
        "created_at": group.created_at,
        "updated_at": group.updated_at,
    }


def _commit_group_authorization_change(
    db: Session, workspace_id: int, *, project_id: int | None = None
) -> None:
    from app.services.collaboration_revocation import revoke_unauthorized_project_work
    from app.services.loop_item_executions.cancellation import (
        request_execution_cancellations,
    )
    from app.services.workspaces.storage import project_ids_for_workspace

    project_ids = (
        [project_id]
        if project_id is not None
        else project_ids_for_workspace(db, workspace_id)
    )
    db.flush()
    pending = [
        run
        for child_id in project_ids
        for run in revoke_unauthorized_project_work(db, child_id)
    ]
    db.commit()
    request_execution_cancellations(pending)
