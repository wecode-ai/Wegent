# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Refresh indexed web documents using the existing replacement and recovery flow."""

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from urllib.parse import urlsplit

from redis.exceptions import RedisError
from sqlalchemy.orm import Session

from app.core.celery_app import celery_app
from app.core.config import settings
from app.core.distributed_lock import DistributedLockUnavailableError, distributed_lock
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.knowledge import (
    INDEX_SUBMISSION_KEY,
    DocumentIndexStatus,
    DocumentStatus,
    KnowledgeDocument,
)
from app.models.user import User
from app.services.context import context_service
from app.services.knowledge.content_scope import assert_user_content_is_mutable
from app.services.knowledge.external_refresh_snapshot import (
    get_external_refresh_snapshot,
    stage_external_refresh_attachment,
)
from app.services.knowledge.index_state_machine import (
    lock_index_document,
    mark_document_index_enqueue_failed,
    mark_document_index_failed,
    prepare_web_refresh_enqueue,
)
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.web_scraper import get_web_scraper_service

logger = logging.getLogger(__name__)
CHECK_KEY = "web_auto_update"
FETCH_TIMEOUT = 120
FETCH_START_INTERVAL = 5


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
    if (
        require_enabled
        and (kb.json or {}).get("spec", {}).get("webAutoUpdateEnabled") is not True
    ):
        return None
    if not KnowledgeService.can_manage_knowledge_document(
        db, kb.id, user.id, document.user_id
    ):
        return None
    return kb, user


def _record_check(document: KnowledgeDocument, error: str | None) -> None:
    config = dict(document.source_config or {})
    config[CHECK_KEY] = {
        "last_checked_at": datetime.now(timezone.utc).isoformat(),
        "last_error": error,
    }
    document.source_config = config


async def _fetch(url: str):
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
        return await asyncio.wait_for(
            get_web_scraper_service().scrape_url(url), timeout=FETCH_TIMEOUT
        )
    finally:
        try:
            lock.release()
        except RedisError:
            logger.warning(
                "Web refresh domain lock could not be released", exc_info=True
            )


def _stage_and_enqueue(
    db: Session, document: KnowledgeDocument, kb: Kind, user: User, body: bytes
) -> str:
    from app.services.knowledge.orchestrator import knowledge_orchestrator

    decision = prepare_web_refresh_enqueue(db, document.id, document.index_generation)
    if not decision.should_enqueue or decision.generation is None:
        return decision.reason
    generation = decision.generation
    replacement, _ = context_service.upload_attachment(
        db,
        user_id=user.id,
        filename=f"{document.name}.md",
        binary_data=body,
        commit=False,
    )
    config = dict(document.source_config or {})
    if not stage_external_refresh_attachment(
        config,
        generation=generation,
        attachment_id=replacement.id,
        web_auto_update=True,
    ):
        raise RuntimeError("The web refresh reservation lost its attachment snapshot")
    config.pop("converted_attachment_id", None)
    document.source_config = config
    document.attachment_id = replacement.id
    document.file_extension = "md"
    document.file_size = len(body)
    _record_check(document, None)
    db.commit()
    try:
        result = knowledge_orchestrator._schedule_indexing_celery(
            db,
            kb,
            document,
            user,
            prepared_index=decision,
            trigger_summary=False,
            trigger="web_auto_update",
        )
    except Exception:
        db.rollback()
        mark_document_index_enqueue_failed(db, document.id, generation)
        raise
    if not result["scheduled"]:
        mark_document_index_enqueue_failed(db, document.id, generation)
        return result["reason"]
    return "scheduled"


@celery_app.task(
    bind=True,
    name="app.tasks.web_auto_update_tasks.refresh_web_document",
    max_retries=8,
    default_retry_delay=15,
)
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
        attachment = context_service.get_context(
            db, source.attachment_id, source.user_id
        )
        original = context_service.get_attachment_binary_data(db, attachment)
        if original is None:
            return "source_attachment_unavailable"
        original_hash = sha256(original).digest()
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
            raise self.retry(exc=exc)
        except (TimeoutError, ValueError):
            body, error = b"", "scrape_failed"
        except (RedisError, DistributedLockUnavailableError):
            body, error = b"", "domain_lock_unavailable"

        document = lock_index_document(db, document_id)
        if (
            source != _eligible_source(document, expected_generation)
            or not settings.WEB_AUTO_UPDATE_SCHEDULE_ENABLED
        ):
            return "source_changed"
        context = _update_context(db, document, require_enabled=True)
        if context is None:
            return "ineligible"
        if error or sha256(body).digest() == original_hash:
            _record_check(document, error)
            db.commit()
            return error or "unchanged"
        kb, user = context
        return _stage_and_enqueue(db, document, kb, user, body)


@celery_app.task(name="app.tasks.web_auto_update_tasks.recover_web_index")
def recover_web_index_task(document_id: int, expected_generation: int):
    from app.services.knowledge.orchestrator import knowledge_orchestrator

    with SessionLocal() as db:
        document = db.get(KnowledgeDocument, document_id)
        if (
            document is None
            or document.source_type != "web"
            or document.index_generation != expected_generation
            or document.index_status != DocumentIndexStatus.FAILED
            or document.status != DocumentStatus.ENABLED
            or not document.attachment_id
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


def enqueue_web_index_recovery(document_id: int, generation: int) -> None:
    try:
        recover_web_index_task.delay(document_id, generation)
    except Exception:
        logger.exception(
            "Cannot enqueue web index recovery for document %d", document_id
        )


@celery_app.task(name="app.tasks.web_auto_update_tasks.fail_stale_web_refresh")
def fail_stale_web_refresh_task(document_id: int, expected_generation: int):
    from app.services.knowledge.index_lease import missing_index_leases
    from app.tasks.knowledge_tasks import _build_stale_processing_error

    with SessionLocal() as db:
        document = lock_index_document(db, document_id)
        if document is None or document.source_type != "web":
            return False
        snapshot = get_external_refresh_snapshot(document, expected_generation)
        if not snapshot or not snapshot.get("web_auto_update"):
            return False
        expired_index_lease = document.index_status == DocumentIndexStatus.INDEXING
        submission = (document.source_config or {}).get(INDEX_SUBMISSION_KEY)
        if expired_index_lease:
            attempt = (document_id, expected_generation, submission)
            if attempt not in missing_index_leases([attempt]):
                return False
        return mark_document_index_failed(
            db,
            document_id,
            expected_generation,
            error=_build_stale_processing_error(
                document.index_status, generation=expected_generation
            ),
            require_stale=True,
            expired_index_lease=expired_index_lease,
            expected_submission_id=submission,
            locked_document=document,
        )
