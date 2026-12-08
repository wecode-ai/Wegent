# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Immutable, bounded pages of a folder's confirmed deletion scope."""

from collections.abc import Iterator
from contextlib import closing
from itertools import islice
from uuid import uuid4

from fastapi import HTTPException
from redis.exceptions import RedisError
from sqlalchemy.orm import Session

import app.stores.tasks as task_stores
from app.core.cache import cache_manager
from app.schemas.project import ProjectTaskDeletionScope

PAGE_SIZE = 50
PAGES_PER_WRITE = 16
SNAPSHOT_TTL = 3600


def project_deletion_snapshot_page(
    db: Session,
    *,
    project_id: int,
    user_id: int,
    client_origin: str,
    cursor: str | None,
) -> ProjectTaskDeletionScope:
    prefix = f"project-deletion:{user_id}:{client_origin}:{project_id}:"
    if cursor is not None:
        try:
            page = cache_manager.get_sync_or_raise(prefix + cursor)
        except RedisError as error:
            raise HTTPException(
                503, "Task deletion scope temporarily unavailable"
            ) from error
        if page is None:
            raise HTTPException(410, "Task deletion scope expired")
        return ProjectTaskDeletionScope.model_validate(page)

    ids = task_stores.task_store.iter_project_task_ids_for_deletion(
        db, project_id=project_id, user_id=user_id, client_origin=client_origin
    )
    with closing(ids):
        return _capture_snapshot(prefix, ids)


def _capture_snapshot(prefix: str, ids: Iterator[int]) -> ProjectTaskDeletionScope:
    snapshot = uuid4().hex
    first = ProjectTaskDeletionScope(
        task_ids=[str(task_id) for task_id in islice(ids, PAGE_SIZE)]
    )
    count = len(first.task_ids)
    page = first
    cursor = None
    page_index = 1
    pending: dict[str, dict] = {}
    while following_ids := [str(task_id) for task_id in islice(ids, PAGE_SIZE)]:
        page.next_cursor = f"{snapshot}:{page_index}"
        if cursor is not None:
            pending[prefix + cursor] = page.model_dump()
            if len(pending) == PAGES_PER_WRITE:
                _store_pages(pending)
                pending.clear()
        cursor = page.next_cursor
        page = ProjectTaskDeletionScope(task_ids=following_ids)
        count += len(following_ids)
        page_index += 1
    if cursor is not None:
        pending[prefix + cursor] = page.model_dump()
    if pending:
        _store_pages(pending)
    first.count = count
    return first


def _store_pages(pages: dict[str, dict]) -> None:
    try:
        stored = cache_manager.set_many_sync(pages, expire=SNAPSHOT_TTL)
    except RedisError as error:
        raise HTTPException(
            503, "Task deletion scope temporarily unavailable"
        ) from error
    if not stored:
        raise HTTPException(503, "Task deletion scope temporarily unavailable")
