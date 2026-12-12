# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Dispatch bounded daily webpage refreshes on the existing Celery workers."""

import asyncio
import logging
from datetime import datetime, timezone
from random import randint

from redis import Redis
from redis.exceptions import RedisError
from sqlalchemy import func
from sqlalchemy.orm import Session, defer, lazyload

from app.core.celery_app import celery_app
from app.core.config import settings
from app.core.distributed_lock import (
    LOCK_KEY_PREFIX,
    DistributedLockUnavailableError,
    distributed_lock,
)
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.knowledge import (
    ContentOrigin,
    DocumentIndexStatus,
    DocumentStatus,
    KnowledgeDocument,
)
from app.schemas.kind import has_indexable_retrieval_config
from app.schemas.knowledge import DocumentSourceType
from app.services.knowledge.web_refresh import WebRefreshDeferred, refresh_web_page
from app.services.knowledge.web_refresh_state import WEB_CHECK_KEY, web_check_due
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)
BATCH_SIZE = 250
MAX_EXAMINED = 50_000
MAX_DISPATCHED = 2_000
MAX_RETRIES = 7
FETCH_MAX_RETRIES = 2
RETRY_VISIBILITY_MARGIN_SECONDS = 60
EXPIRES_SECONDS = 24 * 60 * 60
CURSOR_KEY = "wegent:web-refresh:scan-cursor"
CURSOR_TTL_SECONDS = 7 * 24 * 60 * 60


@celery_app.task(
    name="app.tasks.web_auto_update_tasks.scan_web_documents",
    soft_time_limit=240,
    time_limit=250,
)
@trace_sync(tracer_name="knowledge.web_auto_update")
def scan_web_documents() -> int:
    if not settings.WEB_AUTO_UPDATE_SCHEDULE_ENABLED:
        return 0
    lock = distributed_lock.owned_lock(
        f"{LOCK_KEY_PREFIX}web-refresh:scan", expire_seconds=300
    )
    if not lock.acquire(blocking=False):
        return 0
    try:
        with SessionLocal() as db:
            return _dispatch_due(db, distributed_lock.redis_client)
    finally:
        lock.release()


def _dispatch_due(db: Session, redis: Redis) -> int:
    saved = redis.get(CURSOR_KEY)
    cursor, high_water = (
        map(
            int,
            saved.decode().split(":") if isinstance(saved, bytes) else saved.split(":"),
        )
        if saved
        else (0, 0)
    )
    if not high_water:
        high_water = db.query(func.max(KnowledgeDocument.id)).scalar() or 0

    now = datetime.now(timezone.utc)
    examined = dispatched = 0
    broker = celery_app.conf.broker_url or ""
    # Redis delivers lower priorities first, so interactive work stays ahead.
    options = (
        {"priority": 9} if broker.startswith(("redis:", "rediss:", "sentinel:")) else {}
    )
    while (
        cursor < high_water and examined < MAX_EXAMINED and dispatched < MAX_DISPATCHED
    ):
        count, end, page = _scan_page(
            db, cursor, high_water, min(BATCH_SIZE, MAX_EXAMINED - examined)
        )
        db.rollback()
        if not count:
            cursor = high_water
            break
        examined += count
        for document_id, generation, state, retrieval_config, url in page:
            if (
                isinstance(url, str)
                and url.strip()
                and has_indexable_retrieval_config(retrieval_config)
                and web_check_due(state, now)
            ):
                refresh_web_document_task.apply_async(
                    args=[document_id, generation, now.isoformat()],
                    expires=EXPIRES_SECONDS,
                    **options,
                )
                dispatched += 1
            cursor = document_id
            if dispatched >= MAX_DISPATCHED:
                break
        else:
            cursor = end
        redis.set(CURSOR_KEY, f"{cursor}:{high_water}", ex=CURSOR_TTL_SECONDS)

    if cursor >= high_water:
        redis.delete(CURSOR_KEY)
    logger.info(
        "Web refresh scan examined=%s dispatched=%s cursor=%s high_water=%s",
        examined,
        dispatched,
        cursor,
        high_water,
    )
    return dispatched


def _scan_page(db: Session, cursor: int, high_water: int, maximum: int):
    # Bound primary-key reads even when eligible webpage documents are sparse.
    ids = (
        db.query(KnowledgeDocument.id)
        .filter(KnowledgeDocument.id > cursor, KnowledgeDocument.id <= high_water)
        .order_by(KnowledgeDocument.id)
        .limit(maximum)
        .all()
    )
    if not ids:
        return 0, cursor, []
    rows = (
        db.query(
            KnowledgeDocument.id,
            KnowledgeDocument.index_generation,
            KnowledgeDocument.source_config[WEB_CHECK_KEY],
            Kind.json["spec"]["retrievalConfig"],
            KnowledgeDocument.source_config["url"],
        )
        .join(Kind, Kind.id == KnowledgeDocument.kind_id)
        .filter(
            KnowledgeDocument.id.in_([document_id for (document_id,) in ids]),
            KnowledgeDocument.source_type == DocumentSourceType.WEB.value,
            KnowledgeDocument.origin == ContentOrigin.USER.value,
            KnowledgeDocument.status == DocumentStatus.ENABLED,
            KnowledgeDocument.is_active.is_(True),
            KnowledgeDocument.index_status == DocumentIndexStatus.SUCCESS,
            Kind.kind == "KnowledgeBase",
            Kind.is_active.is_(True),
            Kind.json["spec"]["webAutoUpdateEnabled"].as_boolean().is_(True),
        )
        .order_by(KnowledgeDocument.id)
        .all()
    )
    return len(ids), ids[-1].id, rows


@celery_app.task(
    bind=True,
    name="app.tasks.web_auto_update_tasks.refresh_web_document_task",
    max_retries=MAX_RETRIES,
)
@trace_sync(tracer_name="knowledge.web_auto_update")
def refresh_web_document_task(
    self, document_id: int, generation: int, scheduled_at: str
):
    if not settings.WEB_AUTO_UPDATE_SCHEDULE_ENABLED:
        return "skipped"
    retries = self.request.retries
    retry_window = (
        settings.CELERY_BROKER_VISIBILITY_TIMEOUT - RETRY_VISIBILITY_MARGIN_SECONDS
    )
    try:
        with SessionLocal() as db:
            document = db.get(
                KnowledgeDocument,
                document_id,
                options=[
                    defer(KnowledgeDocument.chunks),
                    lazyload(KnowledgeDocument.external_source),
                ],
            )
            if document is None or document.source_type != DocumentSourceType.WEB.value:
                return "skipped"
            kb = db.get(Kind, document.kind_id)
            if kb is None or kb.kind != "KnowledgeBase":
                return "skipped"
            result = asyncio.run(
                refresh_web_page(
                    db,
                    document,
                    kb,
                    scheduled_at=datetime.fromisoformat(scheduled_at),
                    expected_generation=generation,
                    retry_failure=retries < FETCH_MAX_RETRIES and retry_window >= 1,
                )
            )
            return result["error_code"] or "checked"
    except (WebRefreshDeferred, DistributedLockUnavailableError, RedisError) as error:
        if retries >= MAX_RETRIES or retry_window < 1:
            logger.warning(
                "Web refresh deferred until next scan: document_id=%s", document_id
            )
            return "deferred"
        ceiling = min(6 * 2**retries, retry_window)
        delay = randint(max(1, ceiling // 2), ceiling)
        raise self.retry(exc=error, countdown=delay)
