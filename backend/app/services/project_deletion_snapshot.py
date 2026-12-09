# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Immutable, bounded pages of a folder's confirmed deletion scope."""

from contextlib import closing
from re import fullmatch
from uuid import uuid4

from fastapi import HTTPException
from redis.exceptions import RedisError
from sqlalchemy.orm import Session

import app.stores.tasks as task_stores
from app.core.cache import cache_manager
from app.core.distributed_lock import DistributedLockUnavailableError, distributed_lock
from app.schemas.project import ProjectTaskDeletionScope

PAGE_SIZE = 50
MAX_SNAPSHOT_TASKS = 10_000
SNAPSHOT_TTL = 3600


def project_deletion_snapshot_page(
    db: Session,
    *,
    project_id: int,
    user_id: int,
    client_origin: str,
    cursor: str | None,
) -> ProjectTaskDeletionScope:
    key = f"project-deletion:{user_id}:{client_origin}:{project_id}"
    db.rollback()
    if cursor is not None:
        if fullmatch(r"[0-9a-f]{32}:[1-9][0-9]*", cursor) is None:
            raise HTTPException(410, "Task deletion scope expired")
        try:
            page = cache_manager.get_hash_field_sync(key, cursor)
        except RedisError as error:
            raise HTTPException(
                503, "Task deletion scope temporarily unavailable"
            ) from error
        if page is None:
            raise HTTPException(410, "Task deletion scope expired")
        return ProjectTaskDeletionScope.model_validate(page)

    try:
        lock = distributed_lock.owned_lock(f"project-deletion-capture:{user_id}")
        with lock:
            first, pages = _capture_snapshot(db, project_id, user_id, client_origin)
            lock.reacquire()
            cache_manager.replace_hash_sync(
                key, pages or {"empty": True}, expire=SNAPSHOT_TTL
            )
            return first
    except (RedisError, DistributedLockUnavailableError) as error:
        raise HTTPException(
            503, "Task deletion scope temporarily unavailable"
        ) from error


def _capture_snapshot(
    db: Session, project_id: int, user_id: int, client_origin: str
) -> tuple[ProjectTaskDeletionScope, dict[str, dict]]:
    try:
        with closing(
            task_stores.task_store.iter_project_task_ids_for_deletion(
                db,
                project_id=project_id,
                user_id=user_id,
                client_origin=client_origin,
                limit=MAX_SNAPSHOT_TASKS + 1,
            )
        ) as ids:
            captured = [str(task_id) for task_id in ids]
    finally:
        db.rollback()
    has_more_tasks = len(captured) > MAX_SNAPSHOT_TASKS
    if has_more_tasks:
        captured.pop()

    generation = uuid4().hex
    count = len(captured)
    first = ProjectTaskDeletionScope(task_ids=[], count=count)
    pages = {}
    for offset in range(0, count, PAGE_SIZE):
        following = offset + PAGE_SIZE
        page = ProjectTaskDeletionScope(
            task_ids=captured[offset:following],
            next_cursor=f"{generation}:{following}" if following < count else None,
        )
        if offset == 0:
            first = page.model_copy(
                update={"count": count, "has_more_tasks": has_more_tasks}
            )
        else:
            pages[f"{generation}:{offset}"] = page.model_dump()
    return first, pages
