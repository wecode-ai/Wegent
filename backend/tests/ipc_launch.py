# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Test-only task service projections for SQLite-backed knowledge tests."""

from app.ipc import launch
from app.models.subscription import BackgroundExecution
from app.models.subtask import Subtask, SubtaskRole
from app.models.task import TaskResource


def _states(db, ids):
    return {
        task.id: ((task.json or {}).get("status") or {}).get("status") or ""
        for task in db.query(TaskResource).filter(TaskResource.id.in_(ids))
    }


def _assistants(db, ids):
    return list(
        db.query(Subtask).filter(
            Subtask.id.in_(ids), Subtask.role == SubtaskRole.ASSISTANT
        )
    )


def _start(db, execution_id):
    row = db.get(BackgroundExecution, execution_id)
    if row is None or row.status not in {"PENDING", "RETRYING", "RUNNING"}:
        return False
    row.status = "RUNNING"
    row.version += 1
    db.commit()
    return True


def install(monkeypatch):
    monkeypatch.setattr(launch, "states", _states)
    monkeypatch.setattr(launch, "assistants", _assistants)
    monkeypatch.setattr(launch, "start_subscription", _start)
