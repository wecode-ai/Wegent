# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Refresh indexed web documents using the existing replacement and recovery flow."""

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from random import randint
from urllib.parse import urlsplit

from redis.exceptions import RedisError
from sqlalchemy.orm import Session

from app.core.celery_app import celery_app
from app.core.config import settings
from app.core.distributed_lock import DistributedLockUnavailableError, distributed_lock
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.knowledge import (
    WEB_INDEX_RECOVERY_ATTACHMENT_KEY,
    DocumentIndexStatus,
    DocumentStatus,
    KnowledgeDocument,
)
from app.models.user import User
from app.services.context import context_service
from app.services.knowledge.content_scope import assert_user_content_is_mutable
from app.services.knowledge.index_state_machine import lock_index_document
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.knowledge.web_refresh import (
    record_web_check,
    stage_and_enqueue_web_refresh,
)
from app.services.web_scraper import ScrapedContent, WebScraperService
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)
FETCH_TIMEOUT = 120
FETCH_START_INTERVAL = 5
CRAWLER_CLOSE_TIMEOUT = 10


class DomainBusy(Exception):
    pass


@dataclass(frozen=True)
class WebSource:
    kb_id: int
    user_id: int
    attachment_id: int
    url: str
    updated_at: datetime | None


def _eligible_source(
    document: KnowledgeDocument | None, generation: int
) -> WebSource | None:
    if (
        document is None
        or document.source_type != "web"
        or document.index_generation != generation
        or document.index_status != DocumentIndexStatus.SUCCESS
        or document.status != DocumentStatus.ENABLED
        or not document.is_active
        or not document.attachment_id
    ):
        return None
    url = (document.source_config or {}).get("url")
    if not isinstance(url, str) or not url:
        return None
    return WebSource(
        document.kind_id,
        document.user_id,
        document.attachment_id,
        url,
        document.updated_at,
    )


def _update_context(
    db: Session, document: KnowledgeDocument, *, require_enabled: bool
) -> tuple[Kind, User] | None:
    assert_user_content_is_mutable(document.origin)
    user = db.get(User, document.user_id, populate_existing=True)
    if user is None or not user.is_active:
        return None
    kb, has_access = KnowledgeService.get_knowledge_base(db, document.kind_id, user.id)
    if not has_access or kb is None or not kb.is_active:
        return None
    spec = (kb.json or {}).get("spec", {})
    if require_enabled and (
        spec.get("webAutoUpdateEnabled") is not True or not spec.get("retrievalConfig")
    ):
        return None
    if not KnowledgeService.can_manage_knowledge_document(
        db, kb.id, user.id, document.user_id
    ):
        return None
    return kb, user


async def _fetch(url: str) -> ScrapedContent:
    hostname = urlsplit(url).hostname
    if not hostname:
        raise ValueError("Missing web source hostname")
    host = hostname.rstrip(".").encode("idna").decode("ascii")
    lock = distributed_lock.owned_lock(
        f"web-auto-update:fetch:{host}", expire_seconds=FETCH_TIMEOUT + 30
    )
    if not lock.acquire(blocking=False):
        raise DomainBusy
    try:
        if not lock.redis.set(
            f"web-auto-update:started:{host}", "1", nx=True, ex=FETCH_START_INTERVAL
        ):
            raise DomainBusy
        # Each Celery call owns an event loop. Close its browser before that loop ends.
        scraper = WebScraperService()
        try:
            return await asyncio.wait_for(
                scraper.scrape_url(url), timeout=FETCH_TIMEOUT
            )
        finally:
            try:
                await asyncio.wait_for(scraper.close(), timeout=CRAWLER_CLOSE_TIMEOUT)
            except Exception:
                logger.warning("Cannot close web refresh crawler", exc_info=True)
    finally:
        try:
            lock.release()
        except RedisError:
            logger.warning(
                "Web refresh domain lock could not be released", exc_info=True
            )


@celery_app.task(
    bind=True,
    name="app.tasks.web_auto_update_tasks.refresh_web_document",
    max_retries=None,
)
@trace_sync(tracer_name="knowledge.auto_sync")
def refresh_web_document_task(self, document_id: int, expected_generation: int):
    if not settings.WEB_AUTO_UPDATE_SCHEDULE_ENABLED:
        return "disabled"
    with SessionLocal() as db:
        document = db.get(KnowledgeDocument, document_id)
        source = _eligible_source(document, expected_generation)
        if (
            source is None
            or _update_context(db, document, require_enabled=True) is None
        ):
            return "ineligible"
        db.rollback()
        try:
            result = asyncio.run(_fetch(source.url))
            body = (
                result.content.encode("utf-8")
                if result.success and result.content
                else b""
            )
            error = None if body else (result.error_code or "empty_content")
        except DomainBusy as exc:
            # Contention is an admission delay. Jitter separates competing retry
            # waves, and the original Celery message's expiry bounds the work.
            # Redis may redeliver an ETA message before its worker acknowledges it.
            visibility = settings.CELERY_BROKER_VISIBILITY_TIMEOUT
            max_delay = max(1, visibility - FETCH_TIMEOUT - CRAWLER_CLOSE_TIMEOUT - 1)
            delay = min(
                FETCH_START_INTERVAL * (2 ** min(self.request.retries, 6)),
                max(1, max_delay // 2),
            )
            raise self.retry(
                exc=exc, countdown=randint(delay, min(2 * delay, max_delay))
            )
        except (TimeoutError, ValueError):
            body, error = b"", "scrape_failed"
        except (RedisError, DistributedLockUnavailableError):
            body, error = b"", "domain_lock_unavailable"

        unchanged = False
        if not error:
            attachment = context_service.get_context(
                db, source.attachment_id, source.user_id
            )
            original = context_service.get_attachment_binary_data(db, attachment)
            if original is None:
                error = "source_attachment_unavailable"
            else:
                unchanged = sha256(body).digest() == sha256(original).digest()
            db.rollback()

        document = lock_index_document(db, document_id)
        if (
            source != _eligible_source(document, expected_generation)
            or not settings.WEB_AUTO_UPDATE_SCHEDULE_ENABLED
        ):
            return "source_changed"
        context = _update_context(db, document, require_enabled=True)
        if context is None:
            return "ineligible"
        if error or unchanged:
            record_web_check(document, error)
            db.commit()
            return error or "unchanged"
        kb, user = context
        return stage_and_enqueue_web_refresh(db, document, kb, user, body)


@celery_app.task(name="app.tasks.web_auto_update_tasks.recover_web_index")
@trace_sync(tracer_name="knowledge.auto_sync")
def recover_web_index_task(document_id: int, expected_generation: int):
    from app.services.knowledge.orchestrator import knowledge_orchestrator

    with SessionLocal() as db:
        document = lock_index_document(db, document_id)
        if (
            document is None
            or document.source_type != "web"
            or document.index_generation != expected_generation
            or document.index_status != DocumentIndexStatus.FAILED
            or document.status != DocumentStatus.ENABLED
            or not document.attachment_id
            or (document.source_config or {}).get(WEB_INDEX_RECOVERY_ATTACHMENT_KEY)
            != document.attachment_id
        ):
            return "stale"
        context = _update_context(db, document, require_enabled=False)
        if context is None:
            return "ineligible"
        kb, user = context
        result = knowledge_orchestrator._schedule_indexing_celery(
            db,
            kb,
            document,
            user,
            expected_generation=expected_generation,
            trigger_summary=False,
            trigger="web_index_recovery",
        )
        return "scheduled" if result["scheduled"] else result["reason"]


def enqueue_web_index_recovery(document_id: int, generation: int) -> bool:
    try:
        recover_web_index_task.delay(document_id, generation)
    except Exception:
        logger.exception(
            "Cannot enqueue web index recovery for document %d", document_id
        )
        return False
    return True
