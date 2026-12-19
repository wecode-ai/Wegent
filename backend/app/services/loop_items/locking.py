# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared lock order for Issue mutations, executions and activity projection."""

from sqlalchemy.orm import Session, load_only

from app.models.delivery import LoopItem
from app.models.loop_item_execution import LoopItemExecution


def lock_existing_issue(db: Session, item_id: str | None) -> None:
    """Lock Issue before execution/activity rows without locking missing-key gaps."""
    if not item_id:
        return
    with db.no_autoflush:
        candidate = db.query(LoopItem.id).filter(LoopItem.id == item_id).first()
        if candidate is not None:
            db.query(LoopItem.id).filter(
                LoopItem.id == candidate.id
            ).with_for_update().first()


def lock_issue_executions(
    db: Session, executions: list[LoopItemExecution]
) -> list[LoopItemExecution]:
    """Lock existing Issues, then current execution rows in stable batch order."""
    if not executions:
        return []
    issue_ids = {row.loop_item_id for row in executions if row.loop_item_id}
    with db.no_autoflush:
        if issue_ids:
            existing = db.query(LoopItem.id).filter(LoopItem.id.in_(issue_ids)).all()
            if existing:
                db.query(LoopItem.id).filter(
                    LoopItem.id.in_([row.id for row in existing])
                ).order_by(LoopItem.id).with_for_update().all()
    return (
        db.query(LoopItemExecution)
        .filter(LoopItemExecution.id.in_([row.id for row in executions]))
        .order_by(LoopItemExecution.id)
        .populate_existing()
        .with_for_update()
        .all()
    )


def lock_execution_for_update(
    db: Session, execution_id: int
) -> LoopItemExecution | None:
    """Read current authority after the Issue lock, even under REPEATABLE READ."""
    with db.no_autoflush:
        existing = db.get(
            LoopItemExecution,
            execution_id,
            options=(load_only(LoopItemExecution.loop_item_id),),
        )
        if existing is None:
            return None
        lock_existing_issue(db, existing.loop_item_id)
    return db.get(
        LoopItemExecution, execution_id, with_for_update=True, populate_existing=True
    )


def lock_execution_issue(db: Session, execution_id: int) -> None:
    """Acquire the parent lock before any execution update or row lock."""
    with db.no_autoflush:
        item_id = (
            db.query(LoopItemExecution.loop_item_id)
            .filter(LoopItemExecution.id == execution_id)
            .scalar()
        )
        lock_existing_issue(db, item_id)
