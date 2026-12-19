# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared domain rules for project automation configuration and execution."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from croniter import croniter
from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from app.models.delivery import LoopItem, ProjectChatAgent
from app.models.kind import Kind
from app.services.execution.team_readiness import (
    validate_team_execution_readiness,
)
from app.services.execution_permission_scope import execution_resource_scope
from app.services.project_event_sources import supported_event_type
from app.services.share import team_share_service
from app.utils.schedule_time import next_cron_datetime

TERMINAL_RUN_STATUSES = {"succeeded", "failed", "cancelled", "skipped"}
ACTIVE_RUN_STATUSES = {
    "pending",
    "queued",
    "waiting_runtime",
    "waiting_device",
    "running",
}


@dataclass(frozen=True)
class ProjectAutomationEvent:
    event_type: str
    project_id: str
    subject_id: str
    source: str
    actor_user_id: int | None
    payload: dict
    subject_type: str = "task"
    event_id: str | None = None
    subscription_id: str | None = None
    internal: bool = False


def subscription_rule_path(event: str, subscription: str) -> str:
    """Ordinary subscriptions use a separate namespace from Rust-owned webhooks."""
    return f"event-rule:{event}:{subscription}"


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def utc_aware(
    value: datetime | None,
    naive_timezone: tzinfo = timezone.utc,
) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=naive_timezone)
    return value.astimezone(timezone.utc)


def metadata(row: object) -> dict:
    value = getattr(row, "metadata_json", None)
    return dict(value) if isinstance(value, dict) else {}


class CreationAssignmentChanged(Exception):
    """A later assignment superseded the original task.created dispatch."""


def require_creation_assignment(item: LoopItem, snapshot: dict) -> None:
    """Compare the locked assignment, including reassignments back to the creator."""
    current = item.metadata_json or {}
    history = snapshot.get("assignment_history")
    group = current.get("collaboration_group") or {}
    if (
        (item.assignee_user_id or 0) != (snapshot.get("assignee_user_id") or 0)
        or (item.assignee_team_id or 0) != (snapshot.get("assignee_team_id") or 0)
        or (item.assignee_agent_id or "") != (snapshot.get("assignee_agent_id") or "")
        or (group.get("id") or "") != (snapshot.get("assignee_group_id") or "")
        or (
            isinstance(history, list)
            and len(current.get("assignment_history") or []) != len(history)
        )
    ):
        raise CreationAssignmentChanged


def _observed_timestamp(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        timestamp = datetime.fromisoformat(value)
        return utc_aware(timestamp) if timestamp.tzinfo else None
    except (ValueError, OverflowError):
        return None


def issue_creation_observation(run: dict, task_id: str | None) -> dict:
    """Report this creation's first observed execution without reading a newer turn."""
    event = run.get("event")
    if (
        not isinstance(event, dict)
        or event.get("type") != "task.created"
        or event.get("source") != "wework"
        or not task_id
        or event.get("subject_id") != task_id
    ):
        return {}
    payload = event.get("payload")
    created = _observed_timestamp(
        payload.get("created_at") if isinstance(payload, dict) else None
    )
    started = _observed_timestamp(run.get("first_started_at"))
    fields: dict[str, object] = {"issue_created_at": created, "started_at": started}
    if created and started and started >= created:
        fields["start_latency_ms"] = (started - created) // timedelta(milliseconds=1)
    status = run.get("feedback_handoff_status")
    if status in ("delivered", "unclassified", "unavailable", "stale", "failed"):
        fields["feedback_handoff_status"] = status
    return fields


def status_automation_target(context: object) -> str | None:
    """Return the status that explicitly admitted this automation Run."""
    if not isinstance(context, dict) or not context.get("run_id"):
        return None
    event = context.get("event")
    if not isinstance(event, dict) or event.get("type") != "task.status_changed":
        return None
    payload = event.get("payload")
    value = payload.get("status") if isinstance(payload, dict) else None
    return value if isinstance(value, str) else None


def next_run(
    expression: str,
    timezone_name: str,
    after: datetime,
    workday_only: bool = False,
) -> datetime:
    try:
        tz = ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown timezone"
        ) from exc
    if not croniter.is_valid(expression):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "Invalid cron expression"
        )
    aware = (
        after.replace(tzinfo=timezone.utc) if after.tzinfo is None else after
    ).astimezone(tz)
    from shared.utils.workday import WorkdayCalendarError

    try:
        result = next_cron_datetime(expression, aware, workday_only)
    except WorkdayCalendarError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    return result.astimezone(timezone.utc).replace(tzinfo=None)


def permits_scheduled_run(rule_metadata: dict, trigger: str, at: datetime) -> bool:
    """Keep manual and event work independent from a scheduled workday filter."""
    if trigger != "scheduled" or not rule_metadata.get("workday_only", False):
        return True
    from shared.utils.workday import WorkdayCalendarError, is_china_workday

    try:
        return is_china_workday(at)
    except WorkdayCalendarError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc


def integer(value: object) -> int | None:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def text(value: object) -> str | None:
    return str(value) if isinstance(value, str) and value else None


def runtime_config(value: dict) -> dict:
    runtime = value.get("runtime")
    return dict(runtime) if isinstance(runtime, dict) else {}


def project_agent(
    db: Session, project_id: str, agent_id: str | None
) -> ProjectChatAgent:
    from app.services.collaboration_permissions import collaboration_permission_service

    return collaboration_permission_service.require_project_agent(
        db, project_id, agent_id or ""
    )


@execution_resource_scope()
def wegent_team(
    db: Session,
    user_id: int,
    team_id: int | None,
    *,
    project_id: str | int | None = None,
    require_binding: bool = True,
) -> Kind:
    """Resolve execution access through personal sharing or a project grant."""

    if project_id is not None and team_id is not None:
        from app.services.collaboration_permissions import (
            collaboration_permission_service,
        )

        team = collaboration_permission_service.require_project_team(
            db, project_id, team_id, require_binding=require_binding
        )
    else:
        team = (
            team_share_service.get_resource_for_use(db, team_id, user_id)
            if team_id is not None
            else None
        )
    if team is None or team.kind != "Team" or not team.is_active:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            "Wegent Team is not accessible or active",
        )
    return team


def runnable_wegent_team(
    db: Session,
    user_id: int,
    team_id: int | None,
    *,
    project_id: str | int | None = None,
    require_binding: bool = True,
) -> Kind:
    """Resolve an accessible Team and prove its execution dependencies exist."""

    team = wegent_team(
        db, user_id, team_id, project_id=project_id, require_binding=require_binding
    )
    try:
        validate_team_execution_readiness(
            db,
            team=team,
            execution_user_id=user_id,
        )
    except ValueError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            f"Wegent Team is not runnable: {exc}",
        ) from exc
    return team


def validate_trigger(
    trigger_type: str, event_type: str | None, cron_expression: str | None
) -> None:
    if trigger_type == "manual" and event_type is None and cron_expression is None:
        return
    if trigger_type == "schedule":
        if not cron_expression:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "cron_expression is required for schedule trigger",
            )
        next_run(str(cron_expression), "UTC", utcnow())
        return
    if trigger_type == "event" and event_type and supported_event_type(event_type):
        return
    if trigger_type == "workflow" and event_type is None and cron_expression is None:
        return
    raise HTTPException(
        status.HTTP_422_UNPROCESSABLE_ENTITY, "Unsupported automation trigger"
    )
