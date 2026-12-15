"""Database ordering for personal work; applied before keyset pagination."""

from datetime import datetime

from sqlalchemy import (
    JSON,
    Integer,
    String,
    and_,
    case,
    cast,
    func,
    literal,
    or_,
    select,
    type_coerce,
)
from sqlalchemy.orm import aliased
from sqlalchemy.sql.elements import ColumnElement

from app.models.delivery import LoopItem, LoopItemTaskBinding, loop_datetime_is_unset
from app.models.loop_item_execution import LoopItemExecution


def _approval_attention(user_id: int) -> ColumnElement[bool]:
    latest_id = (
        select(func.max(LoopItemExecution.id))
        .where(
            LoopItemExecution.loop_item_id == LoopItem.id,
        )
        .correlate(LoopItem)
        .scalar_subquery()
    )
    agent = LoopItem.__table__.alias("attention_agent")
    payload = LoopItemExecution.execution_payload
    intent = type_coerce(case((func.json_valid(payload), payload), else_="{}"), JSON)
    origin = intent["origin_context"]
    group = cast(
        LoopItem.metadata_json["collaboration_group"]["id"].as_string(), String
    )
    key = LoopItem.metadata_json["collaboration_group_assignment_key"].as_string()
    leader = origin["collaboration_group"]["leader"]
    leader_id = cast(leader["id"].as_string(), String)
    group_approval = and_(
        LoopItem.assignee_agent_id == "",
        agent.c.cloud_project_id == LoopItem.cloud_project_id,
        agent.c.status == "active",
        loop_datetime_is_unset(agent.c.deleted_at),
        LoopItemExecution.cloud_project_id == LoopItem.cloud_project_id,
        intent["runtime_selection"]["executor_kind"].as_string()
        == "collaboration_group_dispatch",
        origin["dispatch_kind"].as_string() == "collaboration_group",
        origin["dispatch_protocol_version"].as_integer() == 2,
        origin["dispatch_role"].as_string() == "manager",
        origin["dispatch_task_id"].as_string() == LoopItem.id,
        origin["manager_agent_id"].as_string() == agent.c.id,
        group != "",
        key != "",
        cast(origin["collaboration_group_id"].as_string(), String) == group,
        cast(origin["collaboration_group"]["id"].as_string(), String) == group,
        origin["assignment_key"].as_string() == key,
        origin["dispatch_id"].as_string()
        == literal("collaboration-group:") + group + ":" + key,
        leader["kind"].as_string() == "agent",
        or_(
            leader_id == agent.c.id,
            leader_id == cast(agent.c.metadata["wegent_team_id"].as_string(), String),
        ),
    )
    return (
        select(LoopItemExecution.id)
        .select_from(LoopItemExecution)
        .join(
            agent,
            agent.c.id
            == func.coalesce(
                func.nullif(LoopItem.assignee_agent_id, ""), LoopItemExecution.agent_id
            ),
        )
        .where(
            LoopItemExecution.id == latest_id,
            LoopItemExecution.status == "pending_approval",
            agent.c.resource_type == "chat_agent",
            agent.c.created_by_user_id == user_id,
            or_(agent.c.id == LoopItem.assignee_agent_id, group_approval),
        )
        .correlate(LoopItem)
        .exists()
    )


def attention_order(
    user_id: int,
    assigned_only: bool,
    order: str,
    *,
    dialect: str,
) -> tuple[ColumnElement[int], ColumnElement[int], ColumnElement[str]]:
    nodes = LoopItem.__table__.alias("attention_node")
    mine = LoopItem.assignee_user_id == user_id
    request = (
        select(nodes.c.id)
        .where(
            nodes.c.resource_type == "human_request_index",
            nodes.c.parent_id == LoopItem.id,
            nodes.c.assignee_user_id == user_id,
        )
        .exists()
    )
    execution = (
        select(LoopItemExecution.status)
        .where(LoopItemExecution.loop_item_id == LoopItem.id)
        .order_by(LoopItemExecution.id.desc())
        .limit(1)
        .correlate(LoopItem)
        .scalar_subquery()
    )
    binding = aliased(LoopItemTaskBinding)
    bound = (
        select(binding.id)
        .where(
            binding.loop_item_id == LoopItem.id,
            binding.task_user_id == user_id,
            loop_datetime_is_unset(binding.unlinked_at),
        )
        .correlate(LoopItem)
        .exists()
    )
    needs_me = or_(
        request,
        and_(mine, LoopItem.status == "in_review"),
    )
    rank = case(
        (LoopItem.status.in_(["completed", "cancelled", "archived"]), 4),
        (or_(needs_me, _approval_attention(user_id)), 0),
        *(
            [
                (
                    and_(
                        mine,
                        LoopItem.status.in_(["inbox", "pending"]),
                        ~bound,
                        execution.is_(None),
                    ),
                    1,
                ),
                (
                    or_(
                        LoopItem.status == "in_progress",
                        execution.in_(
                            ["queued", "claimed", "running", "cancel_requested"]
                        ),
                    ),
                    2,
                ),
            ]
            if assigned_only
            else []
        ),
        else_=3,
    )
    priority = (
        case(
            (LoopItem.priority == "urgent", 0),
            (LoopItem.priority == "high", 1),
            (LoopItem.priority == "medium", 2),
            (LoopItem.priority == "low", 3),
            else_=4,
        )
        if assigned_only or order == "priority"
        else cast(literal(0), Integer)
    )
    comment_at = (
        select(nodes.c.created_at)
        .where(
            nodes.c.resource_type == "comment",
            nodes.c.loop_item_id == LoopItem.id,
            loop_datetime_is_unset(nodes.c.deleted_at),
        )
        # Include the equality prefix so MySQL can scan the correlated index backwards.
        .order_by(
            nodes.c.loop_item_id.desc(),
            nodes.c.resource_type.desc(),
            nodes.c.created_at.desc(),
        )
        .limit(1)
        .correlate(LoopItem)
        .scalar_subquery()
    )
    completed_at = (
        select(func.max(LoopItemExecution.completed_at))
        .where(
            LoopItemExecution.loop_item_id == LoopItem.id,
            LoopItemExecution.status.in_(["completed", "failed", "cancelled"]),
        )
        .correlate(LoopItem)
        .scalar_subquery()
    )
    # Execution heartbeat/stream updates are deliberately excluded.
    greatest = func.max if dialect == "sqlite" else func.greatest
    activity = greatest(
        LoopItem.updated_at,
        func.coalesce(comment_at, LoopItem.updated_at),
        func.coalesce(completed_at, LoopItem.updated_at),
    )
    if order != "attention":
        rank = case(
            (LoopItem.status.in_(["completed", "cancelled", "archived"]), 4), else_=0
        )
        if order != "priority":
            priority = cast(literal(0), Integer)
    if order == "assignment":
        index = LoopItem.__table__.alias("attention_assignment")
        event = LoopItem.__table__.alias("attention_assignment_event")
        assigned_at = (
            select(func.max(event.c.created_at))
            .select_from(index.join(event, event.c.id == index.c.loop_item_id))
            .where(
                index.c.resource_type == "assignment_index",
                index.c.parent_id == LoopItem.id,
                event.c.resource_type == "comment",
                event.c.metadata["target_type"].as_string() == "human",
                event.c.metadata["target_id"].as_string() == str(user_id),
                mine,
            )
            .correlate(LoopItem)
            .scalar_subquery()
        )
        rank = case(
            (LoopItem.status.in_(["completed", "cancelled", "archived"]), 4),
            (assigned_at.is_(None), 3),
            else_=0,
        )
        activity = func.coalesce(assigned_at, literal(datetime(9999, 1, 1)))
    return rank, priority, cast(activity, String)
