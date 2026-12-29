# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from sqlalchemy import event
from sqlalchemy.orm import ORMExecuteState, Session, SessionTransaction


# UDS queries use a separate connection. Keep reads local after flush, when
# SQLAlchemy has already cleared new/dirty/deleted but writes remain private.
@event.listens_for(Session, "after_flush")
def _track_write(db: Session, flush_context: object) -> None:
    db.info["ipc_pending_writes"] = True


@event.listens_for(Session, "do_orm_execute")
def _track_bulk_write(state: ORMExecuteState) -> None:
    if state.is_update or state.is_delete or state.is_insert:
        state.session.info["ipc_pending_writes"] = True


@event.listens_for(Session, "after_transaction_end")
def _clear_writes(db: Session, transaction: SessionTransaction) -> None:
    if transaction.parent is None:
        db.info.pop("ipc_pending_writes", None)


def has_pending_writes(db: Session) -> bool:
    return bool(
        db.info.get("ipc_pending_writes")
        or db.new
        or db.dirty
        or db.deleted
        or db.in_nested_transaction()
    )
