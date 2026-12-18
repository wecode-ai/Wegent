# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent discovery without resolving credentials, device identities or model names."""

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from threading import Lock
from time import monotonic

from sqlalchemy import (
    JSON,
    Integer,
    case,
    cast,
    func,
    literal,
    select,
    tuple_,
    type_coerce,
)
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.services.cloud_project_visibility import readable_workspace_grant_ids
from app.services.collaboration_permissions import (
    RESOURCE_USE_ROLES,
    collaboration_permission_service,
)
from app.services.workspaces.agent_access import (
    collaboration_agent_grants,
    project_agent_resources,
)
from app.services.workspaces.resource_mapping import agent_catalog_name
from app.services.workspaces.team_support import supported_team
from shared.telemetry.decorators import trace_sync

BotKey = tuple[int, str, str]


def _leader(owner: int, members: object) -> BotKey | None:
    """Match the leader selected by the resource editor, including solo Teams."""
    if not isinstance(members, list) or not members:
        return None
    leader = next(
        (m for m in members if isinstance(m, dict) and m.get("role") == "leader"),
        members[0],
    )
    ref = leader.get("botRef") if isinstance(leader, dict) else None
    if not isinstance(ref, dict):
        return None
    name, namespace = ref.get("name"), ref.get("namespace", "default")
    if not isinstance(name, str) or not isinstance(namespace, str):
        return None
    return owner, namespace, name


def _routing(db: Session, keys: set[BotKey]) -> dict[BotKey, tuple[bool, bool, str]]:
    """Read the editor's shell reference and routing modes without credentials."""
    if not keys:
        return {}
    spec = Kind.json["spec"]
    rows = db.execute(
        select(
            Kind.user_id,
            Kind.namespace,
            Kind.name,
            spec["execution_policy"]["mode"].as_string(),
            spec["model_policy"]["mode"].as_string(),
            spec["shellRef"]["name"].as_string(),
        ).where(
            Kind.kind == "Bot",
            Kind.is_active.is_(True),
            # Keep name as the lookup key. A bare owner column lets SQLite
            # choose the equally ranked user index and scan every unbound Bot.
            Kind.name.in_({name for _, _, name in keys}),
            tuple_(Kind.name, Kind.namespace, cast(Kind.user_id, Integer)).in_(
                (name, namespace, owner) for owner, namespace, name in keys
            ),
        )
    )
    return {
        (owner, namespace, name): (device == "fixed", model == "fixed", shell or "")
        for owner, namespace, name, device, model, shell in rows
    }


@dataclass
class _Access:
    maintain: bool = False
    device: bool = False
    model: bool = False


def _grants(
    db: Session, user_id: int
) -> tuple[dict[int, list[str]], dict[int, _Access]]:
    """Read project bindings and personal delegation grants without mixing rights."""
    workspaces = select(
        ResourceMember.resource_id,
        ResourceMember.entity_id,
        literal(None),
        literal(False),
        literal(False),
    ).where(
        ResourceMember.resource_type == ResourceType.TEAM.value,
        ResourceMember.entity_type == "workspace",
        ResourceMember.entity_id.in_(readable_workspace_grant_ids(db, user_id)),
        ResourceMember.status == MemberStatus.APPROVED.value,
        ResourceMember.role.in_(RESOURCE_USE_ROLES),
    )
    personal = collaboration_agent_grants(db, user_id).subquery()
    rows = db.execute(
        workspaces.union_all(
            select(
                personal.c.resource_id,
                literal(None),
                personal.c.role,
                personal.c.device,
                personal.c.model,
            )
        )
    )
    bindings: dict[int, list[str]] = defaultdict(list)
    roles: dict[int, _Access] = defaultdict(_Access)
    for team_id, workspace_id, role, device, model in rows:
        if workspace_id is not None:
            bindings[team_id].append(workspace_id)
        else:
            access = roles[team_id]
            access.maintain |= role == BaseRole.Maintainer.value
            access.device |= bool(device)
            access.model |= bool(model)
    return bindings, roles


@trace_sync("workspace.agent_market", tracer_name="backend")
def list_agent_market(
    db: Session,
    user_id: int,
    project_id: str | None = None,
    include_activity: bool = False,
) -> list[dict[str, object]]:
    """Read each visible Team once, independent of how many workspaces use it."""
    grants, roles = _grants(db, user_id) if project_id is None else ({}, {})
    # The owner and grant lookups use different indexes. Keep them separate so
    # discovery never needs to scan every Team to evaluate a cross-column OR.
    visible = select(Kind.id).where(Kind.user_id == user_id, Kind.kind == "Team")
    if project_id is not None:
        allowed = collaboration_permission_service.project_issue_teams(
            db, project_id, user_id
        )
        if not allowed:
            return []
        visible = select(Kind.id).where(Kind.id.in_(allowed))
    elif grants or roles:
        shared_ids = grants.keys() | roles.keys()
        visible = visible.union_all(select(Kind.id).where(Kind.id.in_(shared_ids)))
    spec = Kind.json["spec"]
    # Only the owner needs the Bot reference. Shared badges derive solely
    # from explicit resource grants, never from a workspace binding.
    members = (
        case((Kind.user_id == user_id, spec["members"]))
        if project_id is None
        else literal(None)
    )
    query = select(
        Kind.id,
        Kind.user_id,
        Kind.name,
        User.user_name,
        Kind.json["metadata"]["displayName"].label("display_name"),
        members.label("members"),
        case((Kind.user_id == user_id, spec["quick_phrases"][0].as_string())).label(
            "example"
        ),
        spec["description"].as_string().label("description"),
        Kind.json["metadata"]["labels"]["collaboration_category"]
        .as_string()
        .label("category"),
    )
    query = (
        query.outerjoin(User, User.id == Kind.user_id)
        .where(
            Kind.kind == "Team",
            Kind.is_active.is_(True),
            supported_team(db),
            ~Kind.namespace.startswith("projects/"),
            Kind.id.in_(visible),
        )
        .order_by(Kind.name, Kind.id)
    )
    if project_id is not None:
        scoped = project_agent_resources(db, project_id).subquery()
        query = (
            query.outerjoin(scoped, scoped.c.resource_id == Kind.id)
            .where((Kind.user_id == user_id) | scoped.c.resource_id.is_not(None))
            .add_columns(
                scoped.c.resource_id.label("project_grant"),
                scoped.c.device,
                scoped.c.model,
            )
        )
    rows = db.execute(query).all()
    leaders = {row.id: _leader(row.user_id, row.members) for row in rows}
    routing = _routing(db, {key for key in leaders.values() if key})
    agents: list[dict[str, object]] = []
    no_access = _Access()
    empty = (False, False, "")
    counts = (
        _activity.snapshot(db)
        if include_activity and project_id is None and rows
        else None
    )
    for row in rows:
        key = leaders[row.id]
        device, model, shell = routing.get(key, empty) if key else empty
        access = roles.get(row.id, no_access)
        if project_id is not None:
            device, model = bool(row.device), bool(row.model)
        elif row.user_id != user_id:
            device, model = access.device, access.model
        agents.append(
            {
                "id": str(row.id),
                "team_id": row.id,
                "technical_name": row.name if row.user_id == user_id else None,
                # Only the owner edits the underlying Bot. Shared profiles do
                # not need the owner's shell name, which can be a private alias.
                "runtime": (
                    shell if project_id is None and row.user_id == user_id else None
                ),
                "name": agent_catalog_name(row.name, {"displayName": row.display_name}),
                "owner_id": str(row.user_id),
                "owner_type": "user",
                "owner_name": row.user_name or "",
                "status": "unchecked",
                "shared": row.user_id != user_id,
                "can_delegate": (
                    row.id in roles
                    if project_id is None
                    else row.project_grant is not None
                ),
                "can_maintain": access.maintain,
                "workspace_ids": grants.get(row.id, []),
                "capability_description": row.description,
                "category": row.category,
                "example": row.example if isinstance(row.example, str) else None,
                "has_fixed_device": device,
                "has_fixed_model": model,
            }
        )
        if counts is not None:
            agents[-1]["completed_tasks_30d"] = counts.get(row.id, 0)
    return agents


def _recent_completions(db: Session) -> dict[int, int]:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    run = LoopItemExecution
    # Native runners use zero for dispatch. Attribute them to the immutable
    # assignment snapshot, even after the project binding changes.
    payload = type_coerce(
        case(
            (func.json_valid(run.execution_payload) == 1, run.execution_payload),
            else_="{}",
        ),
        JSON,
    )
    native_team = func.coalesce(
        payload["runtime_selection"]["team_ref"].as_integer(),
        payload["team_ref"].as_integer(),
    )
    team = case((run.team_id == 0, native_team), else_=run.team_id).label(
        "activity_team"
    )
    query = (
        select(team, func.count(run.loop_item_id.distinct()))
        .where(
            run.status == "completed",
            run.completed_at.between(now - timedelta(days=30), now),
            run.loop_item_id != "",
        )
        .group_by("activity_team")
    )
    return {
        key: count
        for key, count in db.execute(query)
        if isinstance(key, int) and key > 0
    }


class _MarketActivity:
    """Share one rolling snapshot per worker. Never cache catalog visibility."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._expires = 0.0
        self._counts: dict[int, int] = {}
        self._bind: object = None

    def snapshot(self, db: Session) -> dict[int, int]:
        bind = db.get_bind()
        # Serve the previous snapshot to readers while one worker refreshes it.
        if not self._lock.acquire(blocking=self._bind is not bind):
            return self._counts
        try:
            if self._bind is not bind or monotonic() >= self._expires:
                self._counts = _recent_completions(db)
                self._bind = bind
                self._expires = monotonic() + 3600
            return self._counts
        finally:
            self._lock.release()


_activity = _MarketActivity()
