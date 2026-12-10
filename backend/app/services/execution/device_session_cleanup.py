# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Persist and replay device session closes for deleted project tasks."""

import asyncio
import logging
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta, timezone
from time import monotonic

from sqlalchemy import bindparam, select
from sqlalchemy.dialects import mysql, sqlite
from sqlalchemy.exc import SQLAlchemyError

from app.db.session import AsyncSessionLocal
from app.services.execution.device_socketio import (
    device_session_socket,
    request_device_session_close,
)
from shared.models.db import device_session_closes as closes

logger = logging.getLogger(__name__)
_REPLAY_INTERVAL = 10
_REPLAY_BATCH = 32
_REPLAY_CONCURRENCY = 8
_ROUTE_CACHE_LIMIT = 256
_KEY = (
    (closes.c.user_id == bindparam("owner"))
    & (closes.c.device_id == bindparam("device"))
    & (closes.c.task_id == bindparam("task"))
)


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


async def defer_device_session_close(
    user_id: int, device_id: str, task_id: int
) -> None:
    values = dict(
        user_id=user_id, device_id=device_id, task_id=task_id, retry_at=_now()
    )
    try:
        async with AsyncSessionLocal() as db, db.begin():
            if db.bind.dialect.name == "sqlite":
                statement = sqlite.insert(closes).on_conflict_do_nothing()
            else:
                statement = mysql.insert(closes).on_duplicate_key_update(
                    task_id=closes.c.task_id
                )
            await db.execute(statement, values)
    except SQLAlchemyError as error:
        raise ConnectionError("Device session cleanup storage unavailable") from error


async def _claim_due_closes() -> list[dict[str, int | str]]:
    now = _now()
    async with AsyncSessionLocal() as db, db.begin():
        rows = await db.execute(
            select(closes.c.user_id, closes.c.device_id, closes.c.task_id)
            .where(closes.c.retry_at <= now)
            .order_by(closes.c.retry_at)
            .limit(_REPLAY_BATCH)
            .with_for_update(skip_locked=True)
        )
        records = [
            dict(owner=user_id, device=device_id, task=task_id)
            for user_id, device_id, task_id in rows
        ]
        if records:
            await db.execute(
                closes.update().where(_KEY).values(retry_at=now + timedelta(minutes=5)),
                records,
            )
    return records


async def _replay_close(
    record: dict[str, int | str],
    routes: dict[tuple[int, str], asyncio.Task[str | None]],
) -> None:
    owner, device, task = (
        int(record["owner"]),
        str(record["device"]),
        int(record["task"]),
    )
    try:
        key = (owner, device)
        if key not in routes:
            routes[key] = asyncio.create_task(
                device_session_socket(owner, device, resolve_alias=True)
            )
        socket_id = await routes[key]
        if not socket_id or not await request_device_session_close(
            socket_id, task, 5.0
        ):
            return
        async with AsyncSessionLocal() as db, db.begin():
            await db.execute(closes.delete().where(_KEY), record)
    except Exception:
        logger.exception("Deferred device session close failed for task %s", task)


async def _replay_due_closes() -> None:
    routes: dict[tuple[int, str], asyncio.Task[str | None]] = {}
    cache_expires = monotonic() + _REPLAY_INTERVAL
    while True:
        records = []
        try:
            records = await _claim_due_closes()
            for start in range(0, len(records), _REPLAY_CONCURRENCY):
                if monotonic() >= cache_expires or len(routes) >= _ROUTE_CACHE_LIMIT:
                    routes.clear()
                    cache_expires = monotonic() + _REPLAY_INTERVAL
                await asyncio.gather(
                    *(
                        _replay_close(record, routes)
                        for record in records[start : start + _REPLAY_CONCURRENCY]
                    )
                )
        except Exception:
            logger.exception("Could not claim deferred device session closes")
        await asyncio.sleep(0.2 if len(records) == _REPLAY_BATCH else _REPLAY_INTERVAL)


@asynccontextmanager
async def device_session_cleanup_lifespan():
    worker = asyncio.create_task(_replay_due_closes())
    try:
        yield
    finally:
        worker.cancel()
        with suppress(asyncio.CancelledError):
            await worker
