"""Current execution authority and revocation with Runtime-owned termination."""

import logging
from collections.abc import Iterator

from fastapi import HTTPException
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session, load_only

from app.models.delivery import LoopItem, ProjectChatAgent, loop_datetime_value_is_unset
from app.models.loop_item_execution import LoopItemExecution
from app.schemas.base_role import BaseRole
from app.services.cloud_project_visibility import project_participant_ids
from app.services.cloud_projects.access import (
    CloudProjectAccess,
    require_cloud_project_role,
)
from app.services.collaboration_permissions import (
    PermissionDecision,
    collaboration_permission_service,
)
from app.services.execution_permission_scope import execution_resource_scope
from app.services.loop_item_executions.cancellation import (
    PendingCancellation,
    authorization_revoked,
    execution_cancellation_target,
)
from app.services.runtime_cancellation import RuntimeCancellationTarget
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)
SWEEP_BATCH_SIZE = 100
ACTIVE_WORK_STATUSES = (
    "pending_approval",
    "waiting_runtime",
    "queued",
    "claimed",
    "running",
)


def _require_issue(
    db: Session, access: CloudProjectAccess, execution: LoopItemExecution
) -> None:
    if access.project.task_provider in {"github", "gitlab"}:
        from app.services.loop_items.external_provider import (
            external_loop_item_provider,
        )

        item = external_loop_item_provider.get(
            db, execution.loop_item_id, execution.assigner_user_id
        )
        if str(item["cloud_project_id"]) != str(execution.cloud_project_id):
            raise HTTPException(404, "Issue is not in this project")
        return
    from app.services.loop_items.access import can_view_item

    item = db.get(LoopItem, execution.loop_item_id)
    if item is None or str(item.cloud_project_id) != str(execution.cloud_project_id):
        raise HTTPException(404, "Issue is not in this project")
    if not can_view_item(db, access, item, execution.assigner_user_id):
        raise HTTPException(404, "Issue is not accessible")


def _require_agent_use(
    db: Session, execution: LoopItemExecution, agent_id: str, team_id: int | None = None
) -> None:
    from app.services.execution.team_readiness import validate_team_execution_readiness

    team = None
    if agent_id:
        agent = db.get(ProjectChatAgent, agent_id)
        if agent is not None:
            agent, team = collaboration_permission_service.resolve_project_agent(
                db,
                execution.cloud_project_id,
                agent_id,
                user_id=execution.assigner_user_id,
            )
            team_id = None
            profile_id = execution.runtime_selection.get("runtime_profile_id") or (
                agent.metadata_json or {}
            ).get("default_runtime_profile_id")
            if profile_id and not execution.assignment_pending:
                from app.models.delivery import RuntimeProfile

                profile = db.get(RuntimeProfile, str(profile_id))
                if (
                    profile is None
                    or profile.status != "active"
                    or not loop_datetime_value_is_unset(profile.deleted_at)
                ):
                    raise ValueError("Runtime profile is unavailable")
        elif agent_id.isdecimal():
            team_id = int(agent_id)
        else:
            raise HTTPException(422, "Agent is not enabled in this project")
    if team_id:
        team = collaboration_permission_service.require_project_team(
            db, execution.cloud_project_id, int(team_id)
        )
    if team is not None and not execution.assignment_pending:
        validate_team_execution_readiness(
            db, team=team, execution_user_id=execution.assigner_user_id
        )


def _members(group: dict) -> list[dict]:
    members = [group.get("leader"), *(group.get("members") or [])]
    members.extend(
        stage["assignee"]
        for stage in group.get("stages", [])
        if isinstance(stage, dict) and stage.get("assignee") is not None
    )
    if any(
        not isinstance(member, dict)
        or member.get("kind") not in {"human", "agent"}
        or not member.get("id")
        for member in members
    ):
        raise HTTPException(422, "Collaboration group participants are invalid")
    return members


def _require_group(
    db: Session,
    access: CloudProjectAccess,
    execution: LoopItemExecution,
    *,
    for_comment: bool,
) -> None:
    context = execution.runtime_origin_context
    delegated = context.get("dispatch_protocol_version") == 2
    group = context.get("collaboration_group")
    if delegated and context.get("dispatch_role") == "member":
        from app.services.issue_coordination import coordination_activity

        item = db.get(LoopItem, execution.loop_item_id)
        metadata = item.metadata_json if item else {}
        if (
            not item
            or not context.get("assignment_key")
            or (
                metadata.get("collaboration_group_assignment_key")
                != context["assignment_key"]
                or str((metadata.get("collaboration_group") or {}).get("id"))
                != str(context.get("collaboration_group_id"))
            )
        ):
            raise HTTPException(403, "Collaboration group assignment was superseded")
        root = coordination_activity(db, item, context["dispatch_id"])
        # A signed-off dispatch cannot start another assignment. Its recorded
        # member conversation can still receive an explicitly requested reply.
        continuation = (
            execution.runtime_selection.get("assignment_request") or {}
        ).get("continuation") or {}
        intent = execution.runtime_request
        task_id = context.get("comment_continue_task_id")
        bound_comment = bool(
            task_id
            and context.get("comment_trigger_message_id")
            and (
                task_id == continuation.get("runtime_task_id")
                or (
                    intent.get("newSession") is False
                    and (intent.get("origin") or {}).get("type") == "board_comment"
                    and task_id == intent.get("taskId")
                )
            )
        )
        if not root or not (
            root.status == "active"
            or (root.status == "completed" and (for_comment or bound_comment))
        ):
            raise HTTPException(403, "Collaboration dispatch is no longer active")
        group = root.metadata_json["group"]
    if not isinstance(group, dict):
        return
    current = collaboration_permission_service.require_project_group(
        db, execution.cloud_project_id, str(group.get("id") or "")
    )
    current_members = {
        (member.get("kind"), str(member.get("id")))
        for member in _members((current.json or {}).get("spec", {}))
    }
    humans = project_participant_ids(
        db, access.project, required_role=BaseRole.Developer
    )
    for member in _members(group):
        if (member.get("kind"), str(member.get("id"))) not in current_members:
            raise HTTPException(422, "Collaboration group membership was revoked")
        if member.get("kind") == "agent":
            member_id = str(member["id"])
            if not delegated:
                _require_agent_use(db, execution, member_id)
            elif db.get(ProjectChatAgent, member_id) is not None:
                collaboration_permission_service.require_project_agent(
                    db,
                    execution.cloud_project_id,
                    member_id,
                    user_id=execution.assigner_user_id,
                )
            elif member_id.isdecimal():
                collaboration_permission_service.require_project_team(
                    db, execution.cloud_project_id, int(member_id)
                )
            else:
                raise HTTPException(422, "Collaboration group Agent unavailable")
        elif member.get("kind") != "human" or int(member["id"]) not in humans:
            raise HTTPException(422, "Collaboration group participant cannot execute")


def _device_authorized(db: Session, execution: LoopItemExecution) -> bool:
    if execution.execution_environment == "wegent":
        return True
    device_id = execution.runtime_device_id or execution.execution_device_id
    from app.services.project_runner_grants import (
        checked_offers,
        resolve_execution_device,
    )

    selection = execution.runtime_selection or {}
    try:
        routes = list(selection.get("group_runner_requirements", {}).items())
        if not device_id:
            routes.append((execution.agent_id, selection.get("runner_routing") or {}))
        checked_offers(db, execution.cloud_project_id, routes)
        if not device_id:
            return True
    except HTTPException:
        return False
    from app.services.runner_routing import execution_device_authorized

    runner = resolve_execution_device(
        db, execution, user_id=execution.executor_owner_user_id, device_id=device_id
    )
    return runner is not None and execution_device_authorized(db, execution, runner)


@trace_sync("collaboration.execution_permission", "backend.collaboration")
@execution_resource_scope()
def execution_permission(
    db: Session, execution: LoopItemExecution, *, for_comment: bool = False
) -> PermissionDecision:
    from app.db.session import get_db_session
    from app.services.project_coordination_authority import (
        coordination_scope,
        require_binding,
    )

    try:
        scope = coordination_scope(db, execution)
        if scope is not None:
            # Claims may reuse a REPEATABLE READ transaction. Read current authority
            # in a separate short session without committing the caller's work.
            with get_db_session() as current:
                require_binding(current, execution, scope)
                return _execution_permission(
                    current, execution, for_comment=for_comment
                )
    except HTTPException as exc:
        if exc.status_code >= 500:
            raise
        return PermissionDecision(False, None, reason="project_coordination_revoked")
    return _execution_permission(db, execution, for_comment=for_comment)


def _execution_permission(
    db: Session, execution: LoopItemExecution, *, for_comment: bool = False
) -> PermissionDecision:
    decision = collaboration_permission_service.check(
        db, execution.assigner_user_id, "execute", execution.cloud_project_id
    )
    if not decision.allowed:
        return decision
    try:
        access = require_cloud_project_role(
            db, execution.cloud_project_id, execution.assigner_user_id
        )
        _require_issue(db, access, execution)
        _require_group(db, access, execution, for_comment=for_comment)
        _require_agent_use(db, execution, execution.agent_id or "", execution.team_id)
    except HTTPException as exc:
        if exc.status_code >= 500:
            raise
        logger.debug(
            "Execution authorization denied execution=%s status=%s",
            execution.id,
            exc.status_code,
        )
        return PermissionDecision(
            False, decision.role, decision.sources, "issue_or_resource_unavailable"
        )
    except ValueError:
        return PermissionDecision(
            False, decision.role, decision.sources, "execution_dependencies_unavailable"
        )
    if not _device_authorized(db, execution):
        return PermissionDecision(
            False, decision.role, decision.sources, "device_authorization_revoked"
        )
    return decision


def execution_authorized(db: Session, execution: LoopItemExecution) -> bool:
    return execution_permission(db, execution).allowed


def _revalidate_batch(
    db: Session, rows: list[LoopItemExecution], *, periodic: bool = False
) -> list[PendingCancellation]:
    from app.services.loop_item_executions.service import loop_item_execution_service

    denied = []
    for row in rows:
        if authorization_revoked(row):
            continue
        try:
            decision = execution_permission(db, row)
        except HTTPException as exc:
            if not periodic or exc.status_code < 500:
                raise
            logger.warning(
                "Execution authority unavailable during sweep execution=%s status=%s",
                row.id,
                exc.status_code,
            )
            continue
        if not decision.allowed:
            denied.append((row, decision.reason or "issue_or_resource_unavailable"))
    return loop_item_execution_service.revoke_executions(db, denied)


def revoke_unauthorized_project_work(
    db: Session, project_id: str | int, actor_user_id: int | None = None
) -> list[PendingCancellation]:
    """Upgrade a manual stop if the same transaction revokes its authority."""
    rows = db.query(LoopItemExecution).filter(
        LoopItemExecution.cloud_project_id == str(project_id),
        LoopItemExecution.status.in_((*ACTIVE_WORK_STATUSES, "cancel_requested")),
    )
    if actor_user_id is not None:
        rows = rows.filter(LoopItemExecution.assigner_user_id == actor_user_id)
    return _revalidate_batch(db, rows.all())


def pending_runtime_cancellations(db: Session) -> list[RuntimeCancellationTarget]:
    """Republish durable stops independently of external authority checks."""
    rows = (
        db.query(LoopItemExecution)
        .options(
            load_only(
                LoopItemExecution.executor_owner_user_id,
                LoopItemExecution.execution_device_id,
                LoopItemExecution.runtime_device_id,
                LoopItemExecution.runtime_task_id,
            )
        )
        .filter_by(status="cancel_requested")
        .populate_existing()
        .yield_per(SWEEP_BATCH_SIZE)
    )
    targets = [target for row in rows if (target := execution_cancellation_target(row))]
    db.commit()
    return targets


def iter_revoked_work(db: Session) -> Iterator[list[RuntimeCancellationTarget]]:
    """Yield stops only after each bounded page has released its Issue locks."""
    cursor: tuple[str, str, int] | None = None
    execution = LoopItemExecution
    # Keep new queue arrivals from indefinitely postponing later status ranges.
    high_water = db.scalar(select(func.max(execution.id))) or 0
    while True:
        rows = db.query(execution).filter(
            execution.id <= high_water, execution.status.in_(ACTIVE_WORK_STATUSES)
        )
        if cursor:
            status, device, row_id = cursor
            rows = rows.filter(
                or_(
                    execution.status > status,
                    and_(
                        execution.status == status,
                        execution.execution_device_id > device,
                    ),
                    and_(
                        execution.status == status,
                        execution.execution_device_id == device,
                        execution.id > row_id,
                    ),
                )
            )
        batch = (
            rows.order_by(execution.status, execution.execution_device_id, execution.id)
            .limit(SWEEP_BATCH_SIZE)
            .populate_existing()
            .all()
        )
        targets = []
        if batch:
            last = batch[-1]
            cursor = last.status, last.execution_device_id, last.id
            cancelled = _revalidate_batch(db, batch, periodic=True)
            targets.extend(row.target for row in cancelled if row.target is not None)
        db.commit()
        if targets:
            yield targets
        if len(batch) < SWEEP_BATCH_SIZE:
            return
