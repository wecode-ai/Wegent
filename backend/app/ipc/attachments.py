# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Read attachment bytes after knowledge access checks."""

import httpx
from sqlalchemy import event, inspect
from sqlalchemy.orm import Session, SessionTransaction

from app.ipc.client import post, socket_path
from app.models.subtask_context import SubtaskContext


@event.listens_for(Session, "after_flush")
def _remember_attachment_writes(db: Session, flush_context: object) -> None:
    # Only attachment writes on this connection are invisible to Rust. A
    # pending knowledge document or review update does not affect this read.
    for row in db.new.union(db.dirty):
        if isinstance(row, SubtaskContext) and row.context_type == "attachment":
            attrs = inspect(row).attrs
            if (
                row in db.new
                or attrs.binary_data.history.has_changes()
                or attrs.type_data.history.has_changes()
            ):
                db.info.setdefault("ipc_attachment_writes", set()).add(row.id)


@event.listens_for(Session, "after_transaction_end")
def _clear_attachment_writes(db: Session, transaction: SessionTransaction) -> None:
    if transaction.parent is None:
        db.info.pop("ipc_attachment_writes", None)


def read_attachment(db: Session, context: SubtaskContext) -> bytes | None:
    if context.context_type != "attachment" or not context.storage_key:
        return None
    if isinstance(context, SubtaskContext) and (
        context in db.new
        or context.id in db.info.get("ipc_attachment_writes", ())
        or inspect(context).attrs.binary_data.history.has_changes()
        or inspect(context).attrs.type_data.history.has_changes()
    ):
        from app.services.context import context_service

        return context_service.get_attachment_binary_data(db, context)
    return _read_committed(context)


def _read_committed(context: SubtaskContext) -> bytes | None:
    try:
        return post(
            socket_path(),
            "/uds/attachments/content",
            {
                "context_id": context.id,
                "owner_id": context.user_id,
                "storage_key": context.storage_key,
            },
        )
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 404:
            return None
        raise
