# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Cancel outstanding work in the project archive transaction."""

from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from app.models.delivery import ProjectAutomationRun, loop_datetime_is_unset
from app.models.loop_item_execution import EPOCH_TIME, LoopItemExecution
from app.services.project_automation_domain import ACTIVE_RUN_STATUSES, utcnow
from app.stores.tasks.automation import managed_task_exists


def cancel_project_work(db: Session, project_id: str) -> None:
    """Persist device cancellation intents for the existing queue sweep."""
    now = utcnow()
    execution = LoopItemExecution
    work = db.query(execution).filter(execution.cloud_project_id == project_id)
    changes = {
        "version": execution.version + 1,
        "execution_note": "Project archived",
    }
    # Only work that cannot have reached a Runtime is already stopped.
    work.filter(
        or_(
            execution.status.in_(("waiting_runtime", "pending_approval", "queued")),
            and_(
                execution.status == "claimed",
                loop_datetime_is_unset(execution.start_requested_at),
            ),
        )
    ).update(
        dict(
            changes,
            status="cancelled",
            completed_at=now,
            observed_state="cancelled",
            observed_at=now,
            sync_state="in_sync",
            termination_reason="cancelled_before_start",
            lease_expires_at=EPOCH_TIME,
            error_message="",
        ),
        synchronize_session=False,
    )
    work.filter(execution.status.in_(("claimed", "running"))).update(
        dict(
            changes,
            status="cancel_requested",
            cancel_requested_at=now,
            sync_state="pending",
        ),
        synchronize_session=False,
    )
    _cancel_automation_runs(db, project_id)


def _cancel_automation_runs(db: Session, project_id: str) -> None:
    run = ProjectAutomationRun
    # Runtime-backed runs follow their execution's terminal acknowledgement.
    pending = (
        db.query(LoopItemExecution.id)
        .filter(
            LoopItemExecution.automation_run_id == run.id,
            LoopItemExecution.status == "cancel_requested",
        )
        .exists()
    )
    runs = db.query(run).filter(
        run.cloud_project_id == project_id,
        run.status.in_(ACTIVE_RUN_STATUSES),
        loop_datetime_is_unset(run.deleted_at),
        ~pending,
    )
    runs.filter(run.backend_task_id > 0, managed_task_exists(project_id)).update(
        {"status": "cancel_requested", "due_at": utcnow(), "version": run.version + 1},
        synchronize_session=False,
    )
    runs.update(
        {"status": "cancelled", "completed_at": utcnow(), "version": run.version + 1},
        synchronize_session=False,
    )
