# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Request-scoped, set-based inputs for Issue response projection."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models.delivery import LoopItem, ProjectChatAgent, loop_datetime_is_unset
from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.models.user import User
from app.schemas.base_role import BaseRole, has_permission
from app.services.cloud_projects.access import CloudProjectAccess
from app.services.collaboration_human_assignments import human_task_bindings
from app.services.loop_items.access import (
    issue_participation_filter,
    item_security,
    related_item_filter,
)

if TYPE_CHECKING:
    from app.services.issue_assignments import AssignmentEvent


@dataclass
class LoopItemReadContext:
    executions: dict[str, LoopItemExecution]
    users: dict[int, User]
    agents: dict[str, ProjectChatAgent]
    teams: dict[int, Kind]
    messages: dict[tuple[str, str], ProjectChatMessage]
    human_bindings: dict[str, dict]
    visible_ids: set[str]

    @classmethod
    def load(
        cls,
        db: Session,
        items: list[LoopItem],
        user_id: int,
        access: CloudProjectAccess | None,
    ) -> "LoopItemReadContext":
        return cls.load_for_projects(db, items, user_id, [access] if access else [])

    @classmethod
    def load_for_projects(
        cls,
        db: Session,
        items: list[LoopItem],
        user_id: int,
        accesses: list[CloudProjectAccess],
        *,
        active_assignments: dict[str, list[AssignmentEvent]] | None = None,
    ) -> "LoopItemReadContext":
        access_by_project = {str(access.project.id): access for access in accesses}
        if any(
            item.cloud_project_id
            and str(item.cloud_project_id) not in access_by_project
            for item in items
        ):
            raise ValueError("Issue response context requires its project's access")
        item_ids = [item.id for item in items]
        executions = _latest_executions(db, item_ids)
        user_ids = {item.assignee_user_id for item in items if item.assignee_user_id}
        user_ids.update(
            item.created_by_user_id for item in items if item.created_by_user_id
        )
        agent_ids = {item.assignee_agent_id for item in items if item.assignee_agent_id}
        team_ids = {item.assignee_team_id for item in items if item.assignee_team_id}
        agent_ids.update(row.agent_id for row in executions.values() if row.agent_id)
        team_ids.update(row.team_id for row in executions.values() if row.team_id)
        return cls(
            executions=executions,
            users=(
                {row.id: row for row in db.query(User).filter(User.id.in_(user_ids))}
                if user_ids
                else {}
            ),
            agents=(
                {
                    row.id: row
                    for row in db.query(ProjectChatAgent).filter(
                        ProjectChatAgent.id.in_(agent_ids)
                    )
                }
                if agent_ids
                else {}
            ),
            teams=(
                {row.id: row for row in db.query(Kind).filter(Kind.id.in_(team_ids))}
                if team_ids
                else {}
            ),
            messages=_messages(db, items),
            human_bindings=human_task_bindings(
                db,
                items,
                user_id,
                projects=[access.project for access in accesses],
                active_assignments=active_assignments,
            ),
            visible_ids=_visible_ids(db, items, user_id, access_by_project),
        )


def _latest_executions(
    db: Session, item_ids: list[str]
) -> dict[str, LoopItemExecution]:
    if not item_ids:
        return {}
    # Joining the grouped IDs lets MySQL seek to the last index entry per
    # Issue and fetch only those executions by primary key.
    latest = (
        select(func.max(LoopItemExecution.id).label("id"))
        .where(LoopItemExecution.loop_item_id.in_(item_ids))
        .group_by(LoopItemExecution.loop_item_id)
        .subquery()
    )
    return {
        row.loop_item_id: row
        for row in db.query(LoopItemExecution)
        .select_from(latest)
        .join(LoopItemExecution, LoopItemExecution.id == latest.c.id)
    }


def _visible_ids(
    db: Session,
    items: list[LoopItem],
    user_id: int,
    access_by_project: dict[str, CloudProjectAccess],
) -> set[str]:
    unlinked_invited_ids = {
        item.id
        for item in items
        if not item.cloud_project_id and item.created_by_user_id != user_id
    }
    restricted_ids = {
        item.id
        for item in items
        if item.cloud_project_id
        and (
            any(
                source.get("kind") == "issue_invitation"
                for source in access_by_project[str(item.cloud_project_id)].sources
            )
            or not has_permission(
                access_by_project[str(item.cloud_project_id)].role, BaseRole.Maintainer
            )
            and item_security(
                item, access_by_project[str(item.cloud_project_id)].project
            )
            != "open"
        )
    }
    visible_ids = {item.id for item in items} - restricted_ids - unlinked_invited_ids
    if unlinked_invited_ids:
        visible_ids.update(
            item_id
            for (item_id,) in db.query(LoopItem.id).filter(
                LoopItem.id.in_(unlinked_invited_ids),
                issue_participation_filter(user_id),
            )
        )
    if not restricted_ids:
        return visible_ids
    related_ids = {
        item_id
        for (item_id,) in db.query(LoopItem.id).filter(
            LoopItem.id.in_(restricted_ids), related_item_filter(user_id)
        )
    }
    scopes = {
        str(access.project.id): source["issue_id"]
        for access in access_by_project.values()
        for source in access.sources
        if source.get("kind") == "issue_invitation"
    }
    allowed = {
        item.id
        for item in items
        if str(item.cloud_project_id) not in scopes
        or scopes[str(item.cloud_project_id)] == item.id
    }
    return (visible_ids | related_ids) & allowed


def _messages(
    db: Session, items: list[LoopItem]
) -> dict[tuple[str, str], ProjectChatMessage]:
    pairs = set()
    for item in items:
        metadata = item.metadata_json if isinstance(item.metadata_json, dict) else {}
        state = metadata.get("ai_state")
        message_id = (
            state.get("project_chat_message_id") if isinstance(state, dict) else None
        )
        if isinstance(message_id, str) and message_id:
            pairs.add((item.id, message_id))
    if not pairs:
        return {}
    return {
        (row.task_id, row.message_id): row
        for row in db.query(ProjectChatMessage).filter(
            ProjectChatMessage.task_id.in_({key[0] for key in pairs}),
            ProjectChatMessage.message_id.in_({key[1] for key in pairs}),
            loop_datetime_is_unset(ProjectChatMessage.deleted_at),
        )
        if (row.task_id, row.message_id) in pairs
    }
