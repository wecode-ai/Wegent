# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Task ownership predicates for project automations."""

from sqlalchemy import exists, select
from sqlalchemy.orm import Session, aliased
from sqlalchemy.sql.expression import Exists

from app.models.delivery import ProjectAutomationRun
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource


def managed_task_exists(project_id: str) -> Exists:
    """Match only the Task created by this run, excluding bound continuations."""
    run = ProjectAutomationRun
    labels = TaskResource.json["metadata", "labels"]
    return exists().where(
        TaskResource.id == run.backend_task_id,
        TaskResource.user_id == run.created_by_user_id,
        labels["source"].as_string() == "project_automation",
        labels["projectAutomationRunId"].as_string() == run.id,
        labels["weworkSpaceProjectId"].as_string() == project_id,
    )


def live_managed_assistant(
    db: Session,
    *,
    task_id: int,
    user_id: int,
    team_id: int | None,
    assistant_id: int,
    pipeline_source_id: int | None,
) -> bool:
    """Check the bound rows together without reading messages or listing owner Tasks."""
    query = (
        db.query(Subtask.id)
        .join(TaskResource, TaskResource.id == Subtask.task_id)
        .filter(
            TaskResource.id == task_id,
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.is_active.in_(TaskResource.is_active_query()),
            Subtask.id == assistant_id,
            Subtask.user_id == user_id,
            Subtask.role == SubtaskRole.ASSISTANT,
            Subtask.status.in_((SubtaskStatus.PENDING, SubtaskStatus.RUNNING)),
        )
    )
    if team_id is not None:
        query = query.filter(Subtask.team_id == team_id)
    if pipeline_source_id is not None:
        # Match the handoff writer's order, including closed turns so that
        # cancellation cannot make an older credential current again.
        latest = aliased(Subtask)
        latest_id = (
            select(latest.id)
            .where(latest.task_id == task_id, latest.role == SubtaskRole.ASSISTANT)
            .order_by(latest.message_id.desc(), latest.id.desc())
            .limit(1)
            .scalar_subquery()
        )
        query = query.filter(Subtask.id == latest_id)
        if pipeline_source_id != assistant_id:
            source = aliased(Subtask)
            query = query.join(source, source.id == pipeline_source_id).filter(
                source.task_id == task_id,
                source.user_id == user_id,
                source.team_id == team_id,
                source.role == SubtaskRole.ASSISTANT,
                source.status == SubtaskStatus.COMPLETED,
            )
    return query.first() is not None
