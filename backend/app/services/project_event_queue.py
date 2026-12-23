# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Lease and page the durable incoming queue shared by both workers."""

from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from itertools import zip_longest

from sqlalchemy import Select, and_, case, column, func, literal, or_, select, union_all
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.models.delivery import (
    LoopNode,
    ProjectIncomingEvent,
    loop_datetime_is_unset,
    loop_node_schema,
)
from app.services.project_event_wakeup import (
    NATIVE_DISPATCH,
    NATIVE_QUEUED,
    NATIVE_RETRY,
    READY_EVENT_PREFIX,
)

PROCESSING_LEASE_SECONDS = 300
PROCESSING_STATUSES = ("processing", NATIVE_DISPATCH)
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_SHARED_DEADLINES = "evt:due:1:"
_PYTHON_DEADLINES = "evt:py:1:"
PYTHON_READY_PREFIX = "evt:py:0:"
# GitHub routing can change after commit. Keep these IDs inside Rust's
# shared scan, with a direct seek for the initially Python-owned deliveries.
PYTHON_GITHUB_PREFIX = READY_EVENT_PREFIX + "py:"


def deadline_key(deadline: datetime, event_id: str, *, shared: bool = True) -> str:
    # Same lexicographic range as project-scheduler::incoming::native.
    timestamp = (deadline.replace(tzinfo=timezone.utc) - _EPOCH) // timedelta(
        microseconds=1
    )
    prefix = _SHARED_DEADLINES if shared else _PYTHON_DEADLINES
    return f"{prefix}{timestamp:020}:{event_id}"


def expired_processing(now: datetime) -> ColumnElement[bool]:
    row = ProjectIncomingEvent
    mode = row.metadata_json["collection_mode"].as_string()
    return and_(
        row.status.in_(PROCESSING_STATUSES),
        or_(mode == "internal", and_(row.source == "github", mode == "webhook")),
        or_(
            and_(~loop_datetime_is_unset(row.due_at), row.due_at <= now),
            and_(
                loop_datetime_is_unset(row.due_at),
                row.metadata_json["processing_started_at"].as_string()
                <= (now - timedelta(seconds=PROCESSING_LEASE_SECONDS)).isoformat(),
            ),
        ),
    )


def pending_event(now: datetime) -> ColumnElement[bool]:
    row = ProjectIncomingEvent
    return and_(
        loop_datetime_is_unset(row.deleted_at),
        or_(
            # Editing a GitHub rule can hand an unclaimed receipt back to
            # Python. The caller rechecks ownership at claim time.
            row.status.in_(("received", NATIVE_QUEUED)),
            and_(
                row.status.in_(("failed", NATIVE_RETRY)),
                ~loop_datetime_is_unset(row.due_at),
                row.due_at <= now,
            ),
            expired_processing(now),
        ),
    )


class PendingEventCursor:
    """Page independent queue ranges before routing or decoding metadata."""

    def __init__(self) -> None:
        self._after: dict[str, str] = {}

    def _windows(
        self, now: datetime, key: ColumnElement[str]
    ) -> Iterator[tuple[str, int, Select]]:
        rows = LoopNode.__table__.c
        end = now + timedelta(microseconds=1)
        for start, stop, size in (
            (PYTHON_READY_PREFIX, _PYTHON_DEADLINES, 64),
            (PYTHON_GITHUB_PREFIX, _SHARED_DEADLINES, 64),
            (READY_EVENT_PREFIX, PYTHON_GITHUB_PREFIX, 64),
            (_PYTHON_DEADLINES, deadline_key(end, "", shared=False), 36),
            (_SHARED_DEADLINES, deadline_key(end, ""), 36),
        ):
            yield start, size, (
                select(rows.id, key.label("marker"), literal(start).label("queue"))
                .where(key > self._after.get(start, start), key < stop)
                .order_by(key)
                .limit(size)
            )
        # The resource and status indexes both end in the primary key.
        # Seek to the next receipt first, skipping whole runs of unrelated
        # failures without scanning their rows or filtering JSON before LIMIT.
        for phase, size in (("received", 64), ("processing", 18), ("failed", 18)):
            first = (
                select(func.min(rows.id))
                .where(
                    rows.resource_type == "incoming_event",
                    rows.id > self._after.get(phase, ""),
                )
                .correlate(None)
                .scalar_subquery()
            )
            yield phase, size, (
                select(rows.id, rows.id.label("marker"), literal(phase).label("queue"))
                .where(rows.status == phase, rows.id >= first)
                .order_by(rows.id)
                .limit(size)
            )

    def page(
        self, db: Session, now: datetime, ownership: ColumnElement[bool]
    ) -> list[str]:
        table = LoopNode.__table__
        rows = table.c
        schema = loop_node_schema(db.connection())
        # Only the generated column is indexed when empty prefixes use a sentinel.
        prefix = (
            column("unique_storage_prefix", rows.storage_prefix.type)
            if schema.generated_prefix
            else rows.storage_prefix
        )
        windows = list(self._windows(now, prefix))
        page = union_all(
            *(select(window.subquery()) for _, _, window in windows)
        ).subquery()
        # Legacy producers can move due_at without updating a lease key.
        # The stored status and deadline remain authoritative.
        candidate = and_(
            rows.resource_type == "incoming_event", pending_event(now), ownership
        )
        # Older consumers can finish a delivery without clearing a queue key
        # written by a new producer. Recheck both status and key on cleanup.
        finished = and_(
            rows.resource_type == "incoming_event",
            rows.storage_prefix.startswith("evt:py:"),
            or_(
                rows.status.in_(("processed", "ignored", "unresolved")),
                and_(rows.status == "failed", loop_datetime_is_unset(rows.due_at)),
            ),
        )
        query = (
            select(
                page.c.queue,
                page.c.marker,
                case((candidate, page.c.id)),
                case((finished, rows.storage_prefix)),
            )
            .select_from(page.join(table, rows.id == page.c.id))
            .order_by(page.c.queue, page.c.marker)
        )
        batches: dict[str, list[tuple[str, str, str | None]]] = {
            name: [] for name, _, _ in windows
        }
        stale: set[str] = set()
        for name, marker, event_id, key in db.execute(query):
            batches[name].append((name, marker, event_id))
            if key:
                stale.add(key)
        if stale:
            db.execute(
                table.update()
                .where(prefix.in_(stale), finished)
                .values(
                    storage_prefix=(
                        "" if "storage_prefix" in schema.non_nullable else None
                    )
                )
            )
            db.commit()

        # Give every range a turn without exceeding the worker's claim budget.
        # Never advance a cursor past a delivery omitted by that budget.
        result: dict[str, None] = {}
        self._after.clear()
        for offset, group in enumerate(zip_longest(*batches.values()), 1):
            for entry, (_, size, _) in zip(group, windows):
                if entry is None:
                    continue
                name, marker, event_id = entry
                if offset == len(batches[name]) < size:
                    self._after.pop(name, None)
                else:
                    self._after[name] = marker
                if event_id is not None:
                    result[event_id] = None
                    if len(result) == 100:
                        return list(result)
        return list(result)
