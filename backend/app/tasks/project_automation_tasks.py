# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Periodic dispatch for Wework project automations."""

import asyncio
import logging
from datetime import timedelta

from app.core.celery_app import celery_app
from app.db.session import SessionLocal
from app.models.delivery import ProjectAutomationRun
from app.services.project_automation_domain import utcnow
from app.services.project_automations import project_automation_service
from app.services.project_event_polling_service import (
    check_due_project_event_subscriptions_sync,
)
from app.services.project_incoming_hooks import (
    check_pending_project_incoming_events_sync,
    process_project_incoming_event_sync,
)

logger = logging.getLogger(__name__)


def check_due_project_automations_sync() -> int:
    db = SessionLocal()
    try:
        dispatched = asyncio.run(project_automation_service.check_due(db))
    except Exception:
        db.rollback()
        logger.exception("Project automation scheduler failed")
        return 0
    finally:
        db.close()
    try:
        asyncio.run(_cancel_managed_runs())
    except Exception:
        logger.exception("Managed automation cancellation sweep failed")
    return dispatched


async def _cancel_managed_runs() -> int:
    """Retry durable archive requests without holding locks during dispatch."""
    from app.services.project_automation_managed_execution import (
        project_automation_managed_execution_service,
    )

    now = utcnow()
    run = ProjectAutomationRun
    with SessionLocal() as db:
        batch = (
            db.query(run.id, run.backend_task_id, run.created_by_user_id)
            .filter(
                run.status == "cancel_requested",
                run.backend_task_id > 0,
                run.due_at <= now,
            )
            .order_by(run.due_at, run.id)
            .limit(32)
            .with_for_update(skip_locked=True)
            .all()
        )
        if not batch:
            return 0
        # Rotate unacknowledged requests behind the rest of the queue.
        db.query(run).filter(run.id.in_([row.id for row in batch])).update(
            {"due_at": now + timedelta(minutes=2)}, synchronize_session=False
        )
        db.commit()
    cancelled = 0
    for _, task_id, owner_id in batch:
        try:
            if await project_automation_managed_execution_service.cancel(
                task_id=task_id, user_id=owner_id
            ):
                cancelled += 1
        except Exception:
            logger.exception("Managed cancellation failed task=%s", task_id)
    return cancelled


@celery_app.task(
    name="app.tasks.project_automation_tasks.check_due_project_automations"
)
def check_due_project_automations() -> int:
    return check_due_project_automations_sync()


@celery_app.task(
    name="app.tasks.project_automation_tasks.process_project_incoming_event"
)
def process_project_incoming_event(*, event_id: str) -> int:
    return process_project_incoming_event_sync(event_id)


@celery_app.task(
    name="app.tasks.project_automation_tasks.check_pending_project_incoming_events"
)
def check_pending_project_incoming_events() -> int:
    return check_pending_project_incoming_events_sync()


@celery_app.task(
    name="app.tasks.project_automation_tasks.check_due_project_event_subscriptions"
)
def check_due_project_event_subscriptions() -> int:
    return check_due_project_event_subscriptions_sync()


@celery_app.task(
    name="app.tasks.project_automation_tasks.execute_managed_project_automation"
)
def execute_managed_project_automation(
    *,
    task_id: int,
    assistant_subtask_id: int,
    user_subtask_id: int,
    team_id: int,
    user_id: int,
    prompt: str,
    developer_instruction: str = "",
) -> dict[str, int | str]:
    """Execute one persisted managed Team Task in the Celery worker."""

    from app.services.project_automation_completion import (
        fail_project_automation_dispatch,
    )
    from app.services.project_automation_managed_execution import (
        ManagedTeamExecutionHandle,
        project_automation_managed_execution_service,
    )

    handle = ManagedTeamExecutionHandle(
        task_id=task_id,
        subtask_id=assistant_subtask_id,
    )
    try:
        dispatched = asyncio.run(
            project_automation_managed_execution_service.execute(
                handle=handle,
                user_subtask_id=user_subtask_id,
                team_id=team_id,
                user_id=user_id,
                prompt=prompt,
                developer_instruction=developer_instruction,
            )
        )
    except Exception as exc:
        error = str(exc) or "AI 托管任务派发失败。"
        logger.exception(
            "Managed project automation execution failed: task_id=%s", task_id
        )
        project_automation_managed_execution_service.mark_dispatch_failed(
            task_id=task_id,
            user_id=user_id,
            error=error,
        )
        fail_project_automation_dispatch(task_id=task_id, error=error)
        raise
    return {
        "status": "dispatched" if dispatched else "skipped",
        "task_id": task_id,
    }
