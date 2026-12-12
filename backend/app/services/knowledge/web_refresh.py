# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Shared refresh flow for saved webpage documents."""

import asyncio
import logging
from collections.abc import Coroutine
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256

import httpx
from redis.exceptions import RedisError
from redis.lock import Lock
from sqlalchemy.orm import Session, defer, lazyload, load_only
from sqlalchemy.orm.attributes import flag_modified

from app.core.distributed_lock import (
    LOCK_KEY_PREFIX,
    DistributedLockUnavailableError,
    distributed_lock,
)
from app.models.kind import Kind
from app.models.knowledge import (
    ContentOrigin,
    DocumentIndexStatus,
    DocumentStatus,
    KnowledgeDocument,
)
from app.models.subtask_context import ContextType, SubtaskContext
from app.models.user import User
from app.schemas.kind import has_indexable_retrieval_config
from app.schemas.knowledge import DocumentSourceType, KnowledgeDocumentResponse
from app.services.context import context_service
from app.services.knowledge.attachment_cleanup import (
    WEB_ATTACHMENT_LIFECYCLE_OWNER,
    mark_attachments_for_orphan_cleanup,
)
from app.services.knowledge.external_refresh_snapshot import StagedWebRefresh
from app.services.knowledge.index_state_machine import (
    ACTIVE_INDEX_STATUSES,
    lock_index_document,
)
from app.services.knowledge.web_refresh_state import (
    WEB_CHECK_KEY,
    WEB_HTTP_KEY,
    apply_web_refresh,
    emit_manual_web_refresh,
    record_web_check,
    web_check_due,
)
from app.services.web_scraper.conditional_probe import WebProbe, probe_web_page
from app.services.web_scraper.models import (
    ERROR_FETCH_FAILED,
    ERROR_FETCH_TIMEOUT,
    ERROR_RATE_LIMITED,
)
from app.services.web_scraper.scraper_service import WebScraperService
from app.services.web_scraper.security import WebScraperSecurityError

logger = logging.getLogger(__name__)
RETRYABLE_SCRAPE_ERRORS = {ERROR_FETCH_FAILED, ERROR_FETCH_TIMEOUT, ERROR_RATE_LIMITED}
MIN_DOMAIN_INTERVAL_SECONDS = 3
LEASE_SECONDS = 600
FULL_CHECK_INTERVAL = timedelta(days=7)


class WebRefreshDeferred(Exception):
    """Another refresh is running or the domain is still cooling down."""


@asynccontextmanager
async def _lease(key: str):
    acquisition = asyncio.create_task(asyncio.to_thread(_acquire_lease, key))
    try:
        lock = await asyncio.shield(acquisition)
    except asyncio.CancelledError:
        await _finish_lease_cleanup(_release_after_cancelled_acquire(acquisition))
        raise
    if lock is None:
        raise WebRefreshDeferred("A refresh is already running")
    try:
        yield
    finally:
        await _finish_lease_cleanup(_release_lease(lock))


def _acquire_lease(key: str) -> Lock | None:
    lock = distributed_lock.owned_lock(
        f"{LOCK_KEY_PREFIX}web-refresh:{key}", expire_seconds=LEASE_SECONDS
    )
    return lock if lock.acquire(blocking=False) else None


async def _finish_lease_cleanup(cleanup: Coroutine[None, None, None]) -> None:
    task = asyncio.create_task(cleanup)
    cancelled = False
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            cancelled = True
    if cancelled:
        raise asyncio.CancelledError


async def _release_after_cancelled_acquire(
    acquisition: asyncio.Task[Lock | None],
) -> None:
    try:
        lock = await acquisition
    except (DistributedLockUnavailableError, RedisError):
        logger.warning("Could not acquire a cancelled web refresh lease", exc_info=True)
        return
    if lock is not None:
        await _release_lease(lock)


async def _release_lease(lock: Lock) -> None:
    try:
        await asyncio.to_thread(lock.release)
    except RedisError:
        logger.warning("Could not release a web refresh Redis lease", exc_info=True)


def is_web_auto_update_enabled(kb: Kind) -> bool:
    spec = (kb.json or {}).get("spec") or {}
    return bool(
        kb.is_active
        and has_indexable_retrieval_config(spec.get("retrievalConfig"))
        and spec.get("webAutoUpdateEnabled")
    )


def _identity(document: KnowledgeDocument) -> tuple:
    return (
        document.index_generation,
        document.kind_id,
        document.user_id,
        document.attachment_id,
        document.origin,
        document.source_type,
        (document.source_config or {}).get("url"),
    )


def _auto_eligible(
    document: KnowledgeDocument, kb: Kind, scheduled_at: datetime
) -> bool:
    config = document.source_config or {}
    state = config.get(WEB_CHECK_KEY) or {}
    url = config.get("url")
    return (
        isinstance(url, str)
        and bool(url.strip())
        and is_web_auto_update_enabled(kb)
        and document.origin == ContentOrigin.USER.value
        and document.status == DocumentStatus.ENABLED
        and document.is_active
        and document.index_status == DocumentIndexStatus.SUCCESS
        and web_check_due(state, datetime.now(timezone.utc))
        and (state.get("last_checked_at") or "") < scheduled_at.isoformat()
    )


def _result(code: str | None = None, message: str | None = None, document=None) -> dict:
    return {
        "success": code is None,
        "document": (
            KnowledgeDocumentResponse.model_validate(document) if document else None
        ),
        "error_code": code,
        "error_message": message,
    }


def _recent_validators(config: dict, now: datetime) -> dict:
    validators = config.get(WEB_HTTP_KEY) or {}
    try:
        age = now - datetime.fromisoformat(validators.get("checked_at", ""))
    except (ValueError, TypeError):
        return {}
    return validators if age < FULL_CHECK_INTERVAL else {}


async def _fetch(url: str, *, auto: bool, validators: dict):
    raw_host = httpx.URL(url).raw_host
    if not raw_host:
        raise ValueError("Webpage URL has no hostname")
    domain = raw_host.decode("ascii").rstrip(".").lower()
    async with _lease(f"domain:{domain}"):
        redis = distributed_lock.redis_client
        cooldown = f"wegent:web-refresh:cooldown:{domain}"
        if await asyncio.to_thread(redis.exists, cooldown):
            raise WebRefreshDeferred("The domain was checked recently")
        try:
            probe = await probe_web_page(url, validators) if auto else WebProbe()
            if probe.status in {304, 404, 410}:
                return probe, None
            service = WebScraperService()
            try:
                return probe, await service.scrape_url(url)
            finally:
                try:
                    await service.close()
                except Exception:
                    logger.warning("Could not close webpage crawler", exc_info=True)
        finally:
            await asyncio.to_thread(
                redis.set, cooldown, "1", ex=MIN_DOMAIN_INTERVAL_SECONDS
            )


def _same_body(
    db: Session, attachment_id: int, owner_user_id: int, body: bytes
) -> bool:
    if not attachment_id:
        return False
    attachment = (
        db.query(SubtaskContext)
        .options(load_only(SubtaskContext.context_type, SubtaskContext.type_data))
        .filter_by(
            id=attachment_id,
            user_id=owner_user_id,
            context_type=ContextType.ATTACHMENT.value,
        )
        .first()
    )
    if attachment is None:
        return False
    current = context_service.get_attachment_binary_data(db, attachment)
    return current is not None and sha256(current).digest() == sha256(body).digest()


def _current_target(
    db: Session,
    document_id: int,
    identity: tuple,
    scheduled_at: datetime | None,
    *,
    lock: bool = True,
) -> tuple[KnowledgeDocument, Kind] | None:
    document = (
        lock_index_document(db, document_id, load_external_source=False)
        if lock
        else db.query(KnowledgeDocument)
        .options(
            defer(KnowledgeDocument.chunks), lazyload(KnowledgeDocument.external_source)
        )
        .filter_by(id=document_id)
        .populate_existing()
        .first()
    )
    if (
        document is None
        or _identity(document) != identity
        or document.index_status in ACTIVE_INDEX_STATUSES
    ):
        db.rollback()
        return None
    kb = db.get(Kind, document.kind_id, populate_existing=True)
    if (
        kb is None
        or kb.kind != "KnowledgeBase"
        or not kb.is_active
        or (scheduled_at is not None and not _auto_eligible(document, kb, scheduled_at))
    ):
        db.rollback()
        return None
    return document, kb


async def refresh_web_page(
    db: Session,
    document: KnowledgeDocument,
    kb: Kind,
    *,
    caller: User | None = None,
    scheduled_at: datetime | None = None,
    expected_generation: int | None = None,
    retry_failure: bool = False,
    trigger_indexing: bool = True,
    trigger_summary: bool = False,
) -> dict:
    """Check the source and land only against the document revision we fetched."""
    document_id = document.id
    identity = _identity(document)
    url = (document.source_config or {}).get("url")
    if not url and scheduled_at is None:
        return _result("NO_URL", "Document has no source URL")
    if document.index_status in ACTIVE_INDEX_STATUSES:
        return _result("REFRESH_IN_PROGRESS", "Document indexing is in progress")
    if scheduled_at is not None and (
        document.index_generation != expected_generation
        or not _auto_eligible(document, kb, scheduled_at)
    ):
        return _result("SKIPPED", "Document is no longer due for refresh")
    db.rollback()
    async with _lease(f"document:{document_id}"):
        target = _current_target(db, document_id, identity, scheduled_at, lock=False)
        if target is None:
            return _result("SKIPPED", "Document changed before refresh")
        current, _ = target
        config = dict(current.source_config or {})
        owner_user_id, attachment_id = current.user_id, current.attachment_id
        db.rollback()
        checked_at = datetime.now(timezone.utc)
        status, body, metadata = await _check_page(
            url, config, checked_at, scheduled_at is not None
        )
        if retry_failure and status in RETRYABLE_SCRAPE_ERRORS:
            raise WebRefreshDeferred("Temporary webpage fetch failure")
        try:
            if body is not None:
                if _same_body(db, attachment_id, owner_user_id, body):
                    body = None
                db.rollback()
            return _land_check(
                db,
                document_id,
                identity,
                scheduled_at,
                checked_at,
                status,
                body,
                metadata,
                caller=caller,
                trigger_indexing=trigger_indexing,
                trigger_summary=trigger_summary,
            )
        except Exception:
            db.rollback()
            logger.exception(
                "Could not land webpage refresh for document %s", document_id
            )
            target = _current_target(db, document_id, identity, scheduled_at)
            if target is not None:
                record_web_check(target[0], checked_at, error="REFRESH_FAILED")
                db.commit()
            return _result("REFRESH_FAILED", "Webpage refresh could not be saved")


async def _check_page(url: str | None, config: dict, now: datetime, auto: bool):
    if not isinstance(url, str) or not url:
        return "NO_URL", None, {}
    try:
        probe, scraped = await _fetch(
            url, auto=auto, validators=_recent_validators(config, now)
        )
    except WebScraperSecurityError as error:
        return error.error_code, None, {}
    except (ValueError, httpx.InvalidURL):
        return "INVALID_URL", None, {}
    if probe.status in {404, 410}:
        return f"HTTP_{probe.status}", None, {}
    if probe.status == 304:
        return None, None, {}
    if not scraped.success:
        return scraped.error_code or ERROR_FETCH_FAILED, None, {}
    validators = scraped.http_validators
    if validators:
        validators = {**validators, "checked_at": now.isoformat()}
    return (
        None,
        scraped.content.encode("utf-8"),
        {
            WEB_HTTP_KEY: validators,
            "title": scraped.title,
            "description": scraped.description,
            "scraped_at": scraped.scraped_at.isoformat(),
        },
    )


def _land_check(
    db: Session,
    document_id: int,
    identity: tuple,
    scheduled_at: datetime | None,
    checked_at: datetime,
    error: str | None,
    body: bytes | None,
    metadata: dict,
    *,
    caller: User | None,
    trigger_indexing: bool,
    trigger_summary: bool,
) -> dict:
    target = _current_target(db, document_id, identity, scheduled_at)
    if target is None:
        return _result("SKIPPED", "Document changed during refresh")
    document, kb = target
    if error:
        record_web_check(
            document, checked_at, error=error, missing=error in {"HTTP_404", "HTTP_410"}
        )
        db.commit()
        return _result(error, f"Webpage refresh failed ({error})")
    if body is None:
        if metadata:
            document.source_config = {
                **(document.source_config or {}),
                WEB_HTTP_KEY: metadata[WEB_HTTP_KEY],
            }
        if (
            caller is not None
            and trigger_indexing
            and document.attachment_id
            and document.index_status != DocumentIndexStatus.SUCCESS
            and (kb.json.get("spec") or {}).get("retrievalConfig")
        ):
            return _apply_change(
                db,
                document,
                kb,
                StagedWebRefresh(document.attachment_id, document.file_size, metadata),
                caller=caller,
                trigger_indexing=True,
                trigger_summary=trigger_summary,
            )
        record_web_check(document, checked_at)
        # A metadata-only check should not change the document's business timestamp.
        flag_modified(document, "updated_at")
        db.commit()
        return _result(document=document if caller is not None else None)

    plan = (document.user_id, document.name)
    db.rollback()
    replacement, _ = context_service.upload_attachment(
        db,
        user_id=plan[0],
        filename=f"{plan[1].removesuffix('.md')}.md",
        binary_data=body,
        lifecycle_owner=WEB_ATTACHMENT_LIFECYCLE_OWNER,
    )
    replacement_id = replacement.id
    target = _current_target(db, document_id, identity, scheduled_at)
    if target is None:
        return _result("SKIPPED", "Document changed during refresh")
    return _apply_change(
        db,
        *target,
        StagedWebRefresh(
            replacement_id, len(body), metadata, manual=caller is not None
        ),
        caller=caller,
        trigger_indexing=trigger_indexing,
        trigger_summary=trigger_summary,
    )


def _apply_change(
    db: Session,
    document: KnowledgeDocument,
    kb: Kind,
    staged: StagedWebRefresh,
    *,
    caller: User | None,
    trigger_indexing: bool,
    trigger_summary: bool,
) -> dict:
    if not trigger_indexing or not (kb.json.get("spec") or {}).get("retrievalConfig"):
        previous_ids = {
            value
            for value in (document.attachment_id, document.converted_attachment_id)
            if value
        }
        apply_web_refresh(
            document,
            staged.metadata,
            attachment_id=staged.attachment_id,
            file_size=staged.file_size,
        )
        document.is_active = False
        document.clear_processing_error_payload()
        mark_attachments_for_orphan_cleanup(
            db,
            previous_ids,
            owner_user_id=document.user_id,
            published_attachment_id=staged.attachment_id,
        )
        kb_id, document_id = document.kind_id, document.id
        db.commit()
        if staged.manual:
            emit_manual_web_refresh(
                kb_id, document_id, staged.file_size, reindexed=False
            )
        return _result(document=document if caller is not None else None)

    from app.services.knowledge.orchestrator import knowledge_orchestrator

    user = caller or db.get(User, document.user_id)
    if user is None:
        db.rollback()
        return _result("USER_NOT_FOUND", "Document owner not found")
    result = knowledge_orchestrator._schedule_indexing_celery(
        db,
        kb,
        document,
        user,
        caller_user_id=caller.id if caller is not None else None,
        expected_generation=document.index_generation,
        trigger_summary=trigger_summary,
        trigger="web_refresh" if caller is not None else "web_auto_update",
        staged_web_refresh=staged,
    )
    if not result["scheduled"]:
        record_web_check(document, datetime.now(timezone.utc), error=result["reason"])
        db.commit()
        return _result("REFRESH_FAILED", "Indexing could not be scheduled")
    return _result(document=document if caller is not None else None)
