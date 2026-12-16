# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Resolve execution offers only for the live project Agent binding."""

from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException
from sqlalchemy import BigInteger, LargeBinary, and_, cast, func, or_, select
from sqlalchemy.orm import Session, aliased

from app.models.delivery import CloudProject, ProjectChatAgent, loop_datetime_is_unset
from app.models.kind import Kind
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.runner_routing import (
    ExecutionPolicy,
    ModelIdentity,
    ModelPolicy,
    RunnerSelection,
)
from app.services.cloud_project_visibility import resource_grant_key
from app.services.collaboration_permissions import (
    project_team_grant_join,
    project_team_grant_valid,
)
from app.services.workspaces.agent_access import (
    COLLABORATION_AGENT,
    _active_team,
    _approved,
    _can_offer_group_resources,
    _exact_key,
)

OFFER_SOURCE = "project_agent"


@dataclass(frozen=True)
class ResolvedRouting:
    policy: ExecutionPolicy
    model: ModelIdentity
    candidates: list[Kind]
    source: str
    model_source: str = "agent_fixed"
    recovery_from_environment_id: str | None = None

    project_device_offer: str | None = None
    project_model_offer: str | None = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "version": 1,
            **(
                {"project_device_offer": self.project_device_offer}
                if self.project_device_offer
                else {}
            ),
            **(
                {"project_model_offer": self.project_model_offer}
                if self.project_model_offer
                else {}
            ),
            "execution_policy": self.policy.model_dump(),
            "model": self.model.model_dump(exclude_none=True),
            "source": self.source,
            "model_source": self.model_source,
            **(
                {"recovery_from_environment_id": self.recovery_from_environment_id}
                if self.recovery_from_environment_id
                else {}
            ),
        }


@dataclass(frozen=True)
class ProjectOffer:
    device_id: int | None = None
    model_name: str | None = None
    owner: int | None = None
    device_grant: str | None = None
    model_grant: str | None = None
    model_namespace: str | None = None
    resource_user_id: int | None = None
    device_namespace: str | None = None
    model_kind_id: int | None = None

    @property
    def model_binding(self) -> tuple[int, int] | None:
        """IDs from the checked database rows, never submitted runtime options."""
        if self.model_grant and self.model_kind_id:
            return self.model_kind_id, int(self.model_grant)
        return None

    def model(self, runtime: str) -> ModelIdentity | None:
        if self.model_name is None or runtime == "acp":
            return None
        return ModelIdentity.model_validate(
            {
                "runtime": runtime,
                "source": "cloud",
                "provider": "cloud",
                "model_id": self.model_name,
                "cloud_model": {
                    "name": self.model_name,
                    "type": "user" if self.model_namespace == "default" else "group",
                    "namespace": self.model_namespace,
                    "resource_user_id": self.resource_user_id,
                },
            }
        )

    def provides_device(self, policy: ExecutionPolicy) -> bool:
        return bool(
            self.device_id
            and policy.mode == "fixed"
            and policy.environment_id == str(self.device_id)
        )


def project_offers(
    db: Session, project_id: str, agent_ids: set[str]
) -> dict[str, ProjectOffer]:
    """Read all requested project bindings and their companion rows in one batch."""
    if (
        not agent_ids
        or not project_id.isascii()
        or not project_id.isdecimal()
        or project_id.startswith("0")
    ):
        return {}
    rows = _offered_resources(db, project_id, agent_ids)
    resources = {}
    ambiguous = set()
    for row in rows:
        pair = resources.setdefault(row.agent_id, {})
        if row.kind in pair:
            ambiguous.add(row.agent_id)
        pair[row.kind] = row
    offers = {}
    for agent_id, pair in resources.items():
        if agent_id in ambiguous:
            continue
        device, model = pair.get("Device"), pair.get("Model")
        offers[agent_id] = ProjectOffer(
            device_id=device.id if device else None,
            device_namespace=device.namespace if device else None,
            device_grant=str(device.grant_id) if device else None,
            model_name=model.name if model else None,
            model_kind_id=model.id if model else None,
            model_grant=str(model.grant_id) if model else None,
            model_namespace=model.namespace if model else None,
            resource_user_id=model.user_id if model else None,
            owner=model.grantor if model else None,
        )
    return offers


def _offered_resources(db: Session, project_id: str, agent_ids: set[str]):
    agent = ProjectChatAgent
    team_id = agent.metadata_json["wegent_team_id"].as_string()
    project = aliased(CloudProject)
    space = aliased(Kind)
    binding = aliased(ResourceMember)
    parent = aliased(ResourceMember)
    target = aliased(Kind)
    key = resource_grant_key(db, parent.id)
    workspace_marker = (
        func.json_type if db.get_bind().dialect.name == "sqlite" else func.json_extract
    )(target.json, "$.spec.workspaceOwnerId")
    return db.execute(
        select(
            agent.id.label("agent_id"),
            Kind.user_id.label("grantor"),
            target.namespace,
            target.id,
            target.kind,
            target.name,
            target.user_id,
            ResourceMember.id.label("grant_id"),
        )
        .select_from(agent)
        .join(project, project.id == agent.cloud_project_id)
        .join(space, space.id == project.workspace_id)
        .join(Kind, Kind.id == cast(team_id, BigInteger))
        .join(parent, parent.resource_id == Kind.id)
        .outerjoin(
            binding,
            project_team_grant_join(
                binding, Kind.id, resource_grant_key(db, space.id), project_id
            ),
        )
        .join(User, User.id == Kind.user_id)
        .join(ResourceMember, ResourceMember.entity_id == key)
        .join(target, target.id == ResourceMember.resource_id)
        .where(
            agent.id.in_(agent_ids),
            agent.cloud_project_id == project_id,
            agent.status == "active",
            loop_datetime_is_unset(agent.deleted_at),
            func.coalesce(agent.metadata_json["visibility"].as_string(), "public")
            != "private",
            project.status == "active",
            loop_datetime_is_unset(project.deleted_at),
            space.kind == "CollaborationWorkspace",
            space.is_active.is_(True),
            cast(Kind.id, LargeBinary) == cast(team_id, LargeBinary),
            project_team_grant_valid(binding, agent.created_by_user_id == Kind.user_id),
            _exact_key(parent.resource_type, COLLABORATION_AGENT),
            _exact_key(parent.entity_type, "project"),
            _exact_key(parent.entity_id, project_id),
            _exact_key(parent.role, BaseRole.Developer.value),
            _exact_key(parent.status, "approved"),
            parent.invited_by_user_id == Kind.user_id,
            _active_team(),
            _exact_key(ResourceMember.entity_type, "agent_grant"),
            cast(ResourceMember.entity_id, LargeBinary) == cast(key, LargeBinary),
            ResourceMember.invited_by_user_id == Kind.user_id,
            target.user_id > 0,
            target.is_active.is_(True),
            workspace_marker.is_(None),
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
            (
                _approved(
                    "CollaborationAgentDevice", (BaseRole.Developer,), by_entity=True
                )
                & _exact_key(target.kind, "Device")
            )
            | (
                _approved(
                    "CollaborationAgentModel", (BaseRole.Developer,), by_entity=True
                )
                & _exact_key(target.kind, "Model")
            ),
        )
        .with_for_update(read=True)
    ).all()


def checked_offers(
    db: Session, project_id: str, routes: list[tuple[str, dict]]
) -> list[ProjectOffer]:
    ids = {
        agent
        for agent, route in routes
        if agent
        and (
            route.get("source") == OFFER_SOURCE
            or route.get("model_source") == OFFER_SOURCE
            or "project_device_offer" in route
            or "project_model_offer" in route
        )
    }
    offers = project_offers(db, project_id, ids)
    return [
        _check_route(offers.get(agent, ProjectOffer()), route)
        for agent, route in routes
    ]


def checked_offer(
    db: Session, project_id: str, agent_id: str, snapshot: dict
) -> ProjectOffer:
    return checked_offers(db, project_id, [(agent_id, snapshot)])[0]


def _check_route(offer: ProjectOffer, snapshot: dict) -> ProjectOffer:
    from app.services.runner_routing import routing_error

    device = (
        snapshot.get("source") == OFFER_SOURCE or "project_device_offer" in snapshot
    )
    model = (
        snapshot.get("model_source") == OFFER_SOURCE
        or "project_model_offer" in snapshot
    )
    if not device and not model:
        return ProjectOffer()
    identity = ModelIdentity.model_validate(snapshot["model"])
    if device and (
        not offer.device_grant
        or offer.device_grant != snapshot.get("project_device_offer")
        or identity.source != "cloud"
        or not offer.provides_device(
            ExecutionPolicy.model_validate(snapshot["execution_policy"])
        )
    ):
        raise routing_error(
            "RUNNER_ENVIRONMENT_UNAVAILABLE",
            "The project device authorization has changed",
        )
    if model and (
        not offer.model_grant
        or offer.model_grant != snapshot.get("project_model_offer")
        or identity != offer.model(identity.runtime)
    ):
        raise routing_error(
            "RUNNER_MODEL_UNAVAILABLE", "The project model authorization has changed"
        )
    return ProjectOffer(
        offer.device_id if device else None,
        offer.model_name if model else None,
        offer.owner if model else None,
        model_grant=offer.model_grant if model else None,
        model_kind_id=offer.model_kind_id if model else None,
        device_namespace=offer.device_namespace if device else None,
    )


def offered_policies(
    db: Session,
    project_id: str,
    agent_id: str | None,
    runtime: str,
    policy: ExecutionPolicy,
    model_policy: ModelPolicy,
    selected: RunnerSelection,
    offers: dict[str, ProjectOffer] | None = None,
) -> tuple[ProjectOffer, ExecutionPolicy, ModelPolicy, str, ModelIdentity | None]:
    if offers is None:
        offers = project_offers(db, project_id, {agent_id} if agent_id else set())
    offer = offers.get(agent_id, ProjectOffer())
    source = policy.mode
    if (
        policy.mode == "user_select"
        and offer.device_id
        and (
            not selected.execution_policy
            or selected.execution_policy.mode == "user_select"
            or offer.provides_device(selected.execution_policy)
        )
    ):
        source = OFFER_SOURCE
        policy = ExecutionPolicy(mode="fixed", environment_id=str(offer.device_id))
    offered_model = offer.model(runtime) if model_policy.mode == "user_select" else None
    if offered_model and (not selected.model or selected.model == offered_model):
        model_policy = ModelPolicy(mode="fixed", model=offered_model)
    return offer, policy, model_policy, source, offered_model


def profile_for_runner(
    db: Session,
    profile: Any,
    execution: Any,
    snapshot: dict | None = None,
    *,
    agent_id: str | None = None,
    authorized: ProjectOffer | None = None,
    runner: Kind | None = None,
) -> Any:
    from dataclasses import replace

    from app.schemas.project_chat import ProjectChatWorkspaceBindingView

    device = runner or resolved_environment(db, execution)
    requirements = snapshot or execution.runtime_selection["runner_routing"]
    from app.services.runner_cloud_models import execution_model_values

    offer = authorized or checked_offer(
        db, execution.cloud_project_id, agent_id or execution.agent_id, requirements
    )
    model_id, model_type, options, _account = execution_model_values(
        db,
        offer.owner or execution.assigner_user_id,
        device,
        ModelIdentity.model_validate(requirements["model"]),
        model_binding=offer.model_binding,
    )
    return replace(
        profile,
        owner_user_id=device.user_id,
        model=model_id,
        model_type=model_type,
        model_options=options,
        local_project_id=0,
        # Runner selection does not bind a code project. Project preparation
        # supplies its own workspace when the project has a repository config.
        workspace_binding_override=ProjectChatWorkspaceBindingView(
            type="standalone", status="ready"
        ),
    )


def project_model_options(
    db: Session,
    execution: Any,
    request: Any,
    *,
    member_id: str | None = None,
    authorized: ProjectOffer | None = None,
) -> dict:
    """Compile only a model-scoped credential, never an owner's general token."""
    selection = execution.runtime_selection or {}
    route = (
        selection.get("group_runner_requirements", {}).get(member_id)
        if member_id
        else selection.get("runner_routing")
    ) or {}
    if "project_model_offer" not in route and "project_device_offer" not in route:
        return {}
    from app.services.runtime_work_service import _runtime_model_override_values

    project_id = str(request.cloud_project_id)
    if str(getattr(execution, "cloud_project_id", project_id)) != project_id:
        raise HTTPException(403, "Project authorization mismatch")
    offer = authorized or checked_offer(
        db, project_id, member_id or execution.agent_id, route
    )
    model = ModelIdentity.model_validate(route["model"])
    ref = model.cloud_model
    if (
        ref is None
        or request.model_id != ref.name
        or request.model_type != ref.type
        or request.runtime != model.runtime
        or request.runtime_model_config
        or request.model_options.get("runnerModelProvider")
        or str(request.model_options.get("weworkCloudModelResourceUserId"))
        != str(ref.resource_user_id)
        or request.model_options.get("weworkCloudModelNamespace") != ref.namespace
    ):
        raise HTTPException(
            403, "The requested model differs from the authorized route"
        )
    config, _, _ = _runtime_model_override_values(
        db=db,
        user_id=offer.owner or execution.assigner_user_id,
        runtime=model.runtime,
        model_id=ref.name,
        model_type=ref.type,
        model_options=request.model_options,
        project_group_execution=True,
        model_binding=offer.model_binding,
    )
    if not config:
        raise HTTPException(403, "The authorized project model is unavailable")
    result = {"project_model_config": config}
    if offer.device_id and offer.device_namespace != "default":
        result["project_device_id"] = offer.device_id
    return result


def resolved_environment(db: Session, execution: Any) -> Kind | None:
    """Only an offered route may probe a group device, never a generic catalog."""
    from app.services.runner_routing import active_device

    selection = execution.runtime_selection
    environment = selection.get("resolved_environment_id")
    if not environment:
        return None
    route = selection.get("runner_routing") or {}
    if "project_device_offer" not in route:
        return active_device(db, environment)
    offer = checked_offer(db, execution.cloud_project_id, execution.agent_id, route)
    if str(offer.device_id) != str(environment):
        return None
    return db.get(Kind, offer.device_id)


def resolve_execution_device(
    db: Session, execution: Any, *, user_id: int, device_id: str
) -> Kind | None:
    from app.services.device.identity import (
        resolve_device_alias,
        resolve_owned_device_alias,
    )

    route = execution.runtime_selection.get("runner_routing") or {}
    if "project_device_offer" not in route:
        return resolve_owned_device_alias(db, user_id=user_id, device_id=device_id)
    try:
        offer = checked_offer(db, execution.cloud_project_id, execution.agent_id, route)
    except HTTPException:
        return None
    device = db.get(Kind, offer.device_id)
    if not device or device.user_id != user_id:
        return None
    if device.namespace != "default":
        personal = resolve_owned_device_alias(db, user_id=user_id, device_id=device_id)
        if personal is not None:
            return None
    return resolve_device_alias([device], device_id)
