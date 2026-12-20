# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Wake the native scheduler only for committed incoming event IDs.

The database is the queue. Neither authorization nor event contents cross Redis.
"""

from __future__ import annotations

import asyncio
import logging

import orjson
from sqlalchemy import event
from sqlalchemy.orm import Session, SessionTransaction

from app.core.cache import cache_manager
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)
_CHANNEL = "wegent:project:incoming:v1"
_BATCH_SIZE = 64
_pending: set[asyncio.Task[None]] = set()

# The incoming_event row owns the queue key in its unique storage_prefix.
# Rust moves it to the lease or retry deadline, then clears it at completion.
READY_EVENT_PREFIX = "evt:due:0:"
# Keep opaque receipt IDs in the native range, before the shared 'py:' queue.
READY_RECEIPT_PREFIX = READY_EVENT_PREFIX + "id:"
# A legacy worker claims every "received" event and due "failed" retry.
# Reserve native receipts, Issue creation and GitHub webhooks for current workers.
NATIVE_QUEUED = "queued"
NATIVE_RETRY = "retrying"
NATIVE_DISPATCH = "dispatching"


def public_event_status(stored: str | None) -> str:
    return {
        NATIVE_QUEUED: "received",
        NATIVE_RETRY: "failed",
        NATIVE_DISPATCH: "processing",
    }.get(stored or "", stored or "failed")


@trace_async("project.notify_native_events", tracer_name="backend")
async def notify_native_events(event_ids: list[str]) -> None:
    if not event_ids:
        return
    try:
        for offset in range(0, len(event_ids), _BATCH_SIZE):
            payload = orjson.dumps(event_ids[offset : offset + _BATCH_SIZE])
            await asyncio.wait_for(
                cache_manager.publish(_CHANNEL, payload), timeout=0.5
            )
    except Exception:
        # Never fail a committed Issue or expose Redis credentials on transport errors.
        logger.warning("Project event wake-up deferred to durable recovery")


def notify_committed_events(event_ids: list[str]) -> None:
    """Bridge synchronous MCP tools without blocking an active async server."""
    if not event_ids:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(notify_native_events(event_ids))
        return
    if len(_pending) >= _BATCH_SIZE:
        logger.warning("Project event wake-up capacity reached")
        return
    task = loop.create_task(notify_native_events(event_ids))
    _pending.add(task)
    task.add_done_callback(_pending.discard)


def _on_commit(db: Session) -> None:
    transaction = db.get_nested_transaction() or db.get_transaction()
    pending = db.info.get(_CHANNEL)
    if not pending or transaction is None:
        return
    ids = pending.pop(transaction, {})
    if transaction.parent is not None:
        pending.setdefault(transaction.parent, {}).update(ids)
    elif ids:
        notify_committed_events(list(ids))


def _on_end(db: Session, transaction: SessionTransaction) -> None:
    if transaction.parent is None:
        db.info.pop(_CHANNEL, None)
    elif transaction.nested:
        # A rolled-back savepoint never transfers its IDs to the outer unit.
        db.info.get(_CHANNEL, {}).pop(transaction, None)


def wake_after_commit(db: Session, event_id: str) -> None:
    """Coalesce late binding notifications until the outer commit."""
    transaction = db.get_nested_transaction() or db.get_transaction()
    if transaction is None:
        raise RuntimeError("Project events require an open transaction")
    if not event.contains(db, "after_commit", _on_commit):
        event.listen(db, "after_commit", _on_commit)
        event.listen(db, "after_transaction_end", _on_end)
    db.info.setdefault(_CHANNEL, {}).setdefault(transaction, {})[event_id] = None
