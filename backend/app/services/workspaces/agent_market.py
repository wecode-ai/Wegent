# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent discovery without resolving credentials, device identities or model names."""

import asyncio
import logging
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import Integer, case, cast, func, literal, select, tuple_
from sqlalchemy.orm import Session

from app.core.async_utils import run_in_threadpool_with_cleanup
from app.core.cache import cache_manager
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
from shared.telemetry.decorators import trace_async, trace_sync

logger = logging.getLogger(__name__)
_ACTIVITY_CACHE_TIMEOUT = 0.3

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
    db: Session, user_id: int, project_id: str | None = None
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
    agents = []
    no_access = _Access()
    empty = (False, False, "")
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
    return agents


def _recent_completions(db: Session, team_ids: list[int]) -> dict[int, int]:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    run = LoopItemExecution
    query = (
        select(run.team_id, func.count(run.loop_item_id.distinct()))
        .where(
            run.team_id.in_(team_ids),
            run.status == "completed",
            run.completed_at.between(now - timedelta(days=30), now),
            run.loop_item_id != "",
        )
        .group_by(run.team_id)
    )
    return dict(db.execute(query).all())


@trace_async("workspace.agent_market_activity", tracer_name="backend")
async def add_market_activity(db: Session, agents: list[dict[str, object]]) -> None:
    # Cache aggregates only. The caller resolves the visible Teams on every read.
    keys = {
        team: f"agent-market:completed-30d:{team}"
        for row in agents
        if isinstance(team := row["team_id"], int)
    }
    if not keys:
        return
    try:
        counts = await asyncio.wait_for(
            cache_manager.mget_or_raise(list(keys.values())), _ACTIVITY_CACHE_TIMEOUT
        )
    except Exception as exc:
        logger.warning("Agent activity cache read failed: %s", type(exc).__name__)
        counts = None
    writable = counts is not None
    counts = counts or {}
    missing = [team for team, key in keys.items() if type(counts.get(key)) is not int]
    if missing:
        recent = await run_in_threadpool_with_cleanup(_recent_completions, db, missing)
        fresh = {keys[team]: recent.get(team, 0) for team in missing}
        if writable:
            try:
                await asyncio.wait_for(
                    cache_manager.set_many_or_raise(fresh, expire=3600),
                    _ACTIVITY_CACHE_TIMEOUT,
                )
            except Exception as exc:
                logger.warning(
                    "Agent activity cache write failed: %s", type(exc).__name__
                )
        counts.update(fresh)
    for row in agents:
        team = row["team_id"]
        if isinstance(team, int):
            row["completed_tasks_30d"] = counts[keys[team]]
