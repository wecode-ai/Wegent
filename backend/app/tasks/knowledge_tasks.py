# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Celery tasks for Knowledge Base background operations.

This module provides Celery tasks for:
1. RAG document indexing
2. Document summary generation
3. Knowledge base summary update

These tasks are the unified async mechanism used by both REST API and MCP tools.
"""

import asyncio
import logging
from random import randint
from typing import Optional

from redis.exceptions import RedisError
from sqlalchemy import case, func, true, tuple_

from app.core.celery_app import celery_app
from app.core.config import settings
from app.core.distributed_lock import distributed_lock
from app.db.session import SessionLocal
from app.schemas.knowledge import DocumentProcessingError, DocumentProcessingStage
from app.services.knowledge.processing_errors import (
    build_processing_error,
    map_indexing_exception,
)
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)


def _build_stale_processing_error(
    index_status: object, *, generation: int
) -> DocumentProcessingError:
    """Expose a stable timeout code while keeping stale reasons internal."""
    from app.models.knowledge import DocumentIndexStatus

    conversion_stage = index_status in {
        DocumentIndexStatus.PENDING_CONVERSION,
        DocumentIndexStatus.CONVERTING,
    }
    return build_processing_error(
        stage=(
            DocumentProcessingStage.CONVERSION
            if conversion_stage
            else DocumentProcessingStage.INDEXING
        ),
        code="conversion_timeout" if conversion_stage else "indexing_timeout",
        message=(
            "Document conversion timed out. Please retry."
            if conversion_stage
            else "Document indexing timed out. Please retry."
        ),
        retryable=True,
        generation=generation,
    )


KNOWLEDGE_INDEX_LOCK_TIMEOUT_SECONDS = settings.KNOWLEDGE_INDEX_LOCK_TIMEOUT_SECONDS
KNOWLEDGE_INDEX_LOCK_EXTEND_INTERVAL_SECONDS = (
    settings.KNOWLEDGE_INDEX_LOCK_EXTEND_INTERVAL_SECONDS
)
KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS = (
    settings.KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS
)
_INDEX_BACKPRESSURE_RETRIES = "knowledge_index_backpressure_retries"


def _enqueue_document_summary_task(
    *,
    document_id: int,
    user_id: int,
    user_name: str,
) -> None:
    """Enqueue document summary generation without blocking the indexing task."""
    try:
        generate_document_summary_task.delay(
            document_id=document_id,
            user_id=user_id,
            user_name=user_name,
        )
        logger.info(
            f"[Celery RAG Indexing] Enqueued document summary task: "
            f"document_id={document_id}, user_id={user_id}"
        )
    except Exception as exc:
        logger.warning(
            f"[Celery RAG Indexing] Failed to enqueue document summary task for "
            f"document {document_id}: {exc}",
            exc_info=True,
        )


@celery_app.task(
    bind=True,
    name="app.tasks.knowledge_tasks.import_external_document",
)
@trace_sync(
    span_name="knowledge.import_external_document",
    tracer_name="knowledge.tasks",
    extract_attributes=lambda self, document_id, expected_generation: {
        "knowledge.document_id": document_id,
        "knowledge.expected_generation": expected_generation,
    },
)
def import_external_document_task(self, document_id: int, expected_generation: int):
    """
    Celery task for importing one external provider document.

    Claims the queued generation once, fetches the external document body,
    creates the attachment, and reuses the regular indexing pipeline.
    Duplicate or older messages are skipped before contacting the provider.
    Failures are recorded on the document as a structured processing error
    instead of deleting the placeholder.

    Args:
        document_id: Placeholder KnowledgeDocument ID with external identity
        expected_generation: Generation captured when this message was enqueued
    """
    from app.models.knowledge import KnowledgeDocument
    from app.models.user import User
    from app.services.knowledge.external_document_import import (
        run_external_document_import,
    )
    from app.services.knowledge.index_state_machine import (
        begin_external_import_attempt,
    )

    with SessionLocal() as db:
        attempt = begin_external_import_attempt(db, document_id, expected_generation)
        if not attempt.should_execute:
            from shared.event_reporting.catalogs.knowledge import observe

            observe(
                "knowledge.external.import.attempt.finished",
                lambda: {
                    "document_id": document_id,
                    "status": "skipped",
                    "data": {
                        "generation": expected_generation,
                        "reason": attempt.reason,
                        "task_id": self.request.id,
                    },
                },
            )
            logger.info(
                "[Celery External Import] Skipping document_id=%s "
                "generation=%s reason=%s",
                document_id,
                expected_generation,
                attempt.reason,
            )
            return
        document = (
            db.query(KnowledgeDocument)
            .filter(KnowledgeDocument.id == document_id)
            .first()
        )
        if document is None:
            from shared.event_reporting.catalogs.knowledge import observe

            observe(
                "knowledge.external.import.attempt.finished",
                lambda: {
                    "document_id": document_id,
                    "status": "skipped",
                    "data": {
                        "generation": expected_generation,
                        "reason": "document_missing",
                        "task_id": self.request.id,
                    },
                },
            )
            # Deleted between the claim and this read; nothing to revive.
            logger.info(
                "[Celery External Import] Document %s no longer exists; skipping",
                document_id,
            )
            return
        user = db.query(User).filter(User.id == document.user_id).first()
        logger.info(
            "[Celery External Import] Fetching body document_id=%s generation=%s "
            "task_id=%s",
            document_id,
            attempt.generation,
            getattr(self.request, "id", None) or "unavailable",
        )
        run_external_document_import(db, document, user, generation=attempt.generation)


@celery_app.task(
    bind=True,
    name="app.tasks.knowledge_tasks.index_document",
    max_retries=settings.KNOWLEDGE_INDEX_LOCK_MAX_RETRIES,
    default_retry_delay=settings.KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS,
)
def index_document_task(
    self,
    knowledge_base_id: str,
    attachment_id: int,
    retriever_name: str,
    retriever_namespace: str,
    embedding_model_name: str,
    embedding_model_namespace: str,
    user_id: int,
    user_name: str,
    document_id: Optional[int] = None,
    index_generation: int = 0,
    splitter_config_dict: Optional[dict] = None,
    trigger_summary: bool = True,
    caller_user_id: int | None = None,
    trigger: str = "upload",
):
    """Start one document attempt and submit it without waiting for indexing."""
    from app.services.knowledge.index_lease import (
        release_index_lease,
        start_index_lease,
    )
    from app.services.knowledge.index_state_machine import (
        check_document_index_start,
        get_document_index_lock_name,
        mark_document_index_failed,
        mark_document_index_started,
        requeue_unaccepted_index,
    )
    from app.services.knowledge.indexing import run_document_indexing
    from app.services.rag.remote_gateway import (
        IndexSubmissionUnknown,
        RemoteRagGatewayError,
    )

    if document_id is None:
        raise ValueError("Indexing requires a knowledge document ID")
    task_id = getattr(self.request, "id", "unknown")
    retry_count = getattr(self.request, "retries", 0)
    retry_headers = self.request.headers or {}
    backpressure_retries = retry_headers.get(_INDEX_BACKPRESSURE_RETRIES, 0)
    lock_retry_limit = self.max_retries + backpressure_retries
    lock_name = get_document_index_lock_name(document_id)
    with distributed_lock.acquire_watchdog_context(
        lock_name,
        expire_seconds=KNOWLEDGE_INDEX_LOCK_TIMEOUT_SECONDS,
        extend_interval_seconds=KNOWLEDGE_INDEX_LOCK_EXTEND_INTERVAL_SECONDS,
    ) as acquired:
        if not acquired:
            if retry_count < lock_retry_limit:
                logger.warning(
                    f"[Celery RAG Indexing] Lock held, scheduling retry: "
                    f"task_id={task_id}, document_id={document_id}, "
                    f"index_generation={index_generation}, retry={retry_count + 1}/{lock_retry_limit}, "
                    f"countdown={KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS}s"
                )
                raise self.retry(
                    exc=RuntimeError(
                        f"knowledge_index_lock_held:{document_id}:{index_generation}"
                    ),
                    countdown=KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS,
                    max_retries=lock_retry_limit,
                )

            logger.warning(
                f"[Celery RAG Indexing] Lock retry exhausted, skipping task: "
                f"task_id={task_id}, document_id={document_id}, "
                f"index_generation={index_generation}, retries={retry_count}, "
                "reason=lock_retry_exhausted"
            )
            return {
                "status": "skipped",
                "reason": "lock_retry_exhausted",
                "document_id": document_id,
                "knowledge_base_id": knowledge_base_id,
                "index_generation": index_generation,
            }

        with SessionLocal() as state_db:
            start_decision = check_document_index_start(
                state_db, document_id, index_generation
            )

        if start_decision.should_execute:
            try:
                lease_token = start_index_lease(document_id, index_generation)
            except RedisError as exc:
                raise self.retry(
                    exc=exc,
                    countdown=KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS,
                    max_retries=lock_retry_limit,
                )
            with SessionLocal() as state_db:
                start_decision = mark_document_index_started(
                    state_db,
                    document_id,
                    index_generation,
                    submission_id=lease_token,
                )
            if not start_decision.should_execute:
                release_index_lease(document_id, index_generation, lease_token)

        if not start_decision.should_execute:
            logger.info(
                f"[Celery RAG Indexing] Task skipped: task_id={task_id}, "
                f"document_id={document_id}, attachment_id={attachment_id}, "
                f"index_generation={index_generation}, reason={start_decision.reason}"
            )
            return {
                "status": "skipped",
                "reason": start_decision.reason,
                "document_id": document_id,
                "knowledge_base_id": knowledge_base_id,
                "index_generation": index_generation,
            }

        try:
            result = run_document_indexing(
                knowledge_base_id=knowledge_base_id,
                attachment_id=attachment_id,
                retriever_name=retriever_name,
                retriever_namespace=retriever_namespace,
                embedding_model_name=embedding_model_name,
                embedding_model_namespace=embedding_model_namespace,
                user_id=user_id,
                user_name=user_name,
                caller_user_id=caller_user_id,
                splitter_config_dict=splitter_config_dict,
                document_id=document_id,
                trigger_summary=trigger_summary,
                generation=index_generation,
                trigger=trigger,
            )
            if result.get("status") == "skipped":
                release_index_lease(document_id, index_generation, lease_token)
                with SessionLocal() as db:
                    mark_document_index_failed(
                        db,
                        document_id,
                        index_generation,
                        error=map_indexing_exception(
                            RuntimeError("Document indexing preparation was skipped"),
                            generation=index_generation,
                        ),
                    )
                return {**result, "index_generation": index_generation}
        except IndexSubmissionUnknown:
            logger.warning(
                "Index submission response lost: document_id=%s generation=%s trigger=%s",
                document_id,
                index_generation,
                trigger,
            )
            return {
                "status": "submission_unknown",
                "index_generation": index_generation,
            }
        except Exception as exc:
            if (
                isinstance(exc, RemoteRagGatewayError)
                and exc.is_index_backpressure
                and backpressure_retries
                < settings.KNOWLEDGE_INDEX_BACKPRESSURE_MAX_RETRIES
            ):
                with SessionLocal() as db:
                    requeued = requeue_unaccepted_index(
                        db, document_id, index_generation
                    )
                release_index_lease(document_id, index_generation, lease_token)
                if not requeued:
                    return {
                        "status": "skipped",
                        "reason": "inactive_attempt",
                        "index_generation": index_generation,
                    }
                delay = settings.KNOWLEDGE_INDEX_BACKPRESSURE_RETRY_DELAY_SECONDS
                countdown = randint(delay, 2 * delay)
                logger.info(
                    "Index submission deferred: document_id=%s generation=%s code=%s retry_in=%ss",
                    document_id,
                    index_generation,
                    exc.code,
                    countdown,
                )
                raise self.retry(
                    exc=exc,
                    countdown=countdown,
                    headers={
                        **retry_headers,
                        _INDEX_BACKPRESSURE_RETRIES: backpressure_retries + 1,
                    },
                    max_retries=retry_count + 1,
                ) from exc
            release_index_lease(document_id, index_generation, lease_token)
            with SessionLocal() as db:
                mark_document_index_failed(
                    db,
                    document_id,
                    index_generation,
                    error=map_indexing_exception(exc, generation=index_generation),
                )
            raise

        return {"status": "accepted", "index_generation": index_generation}


@celery_app.task(
    bind=True,
    name="app.tasks.knowledge_tasks.generate_document_summary",
    max_retries=3,
    default_retry_delay=30,
    retry_backoff=True,
    retry_backoff_max=300,
)
def generate_document_summary_task(
    self,
    document_id: int,
    user_id: int,
    user_name: str,
):
    """
    Celery task for document summary generation.

    Args:
        document_id: Document ID
        user_id: User ID
        user_name: Username
    """
    logger.info(
        f"[Celery Summary] Task started: document_id={document_id}, user_id={user_id}"
    )

    db = SessionLocal()
    try:
        global_summary_enabled = getattr(settings, "SUMMARY_ENABLED", False)
        if not global_summary_enabled:
            logger.info(f"[Celery Summary] Skipping: global summary not enabled")
            return {
                "status": "skipped",
                "reason": "global_summary_disabled",
                "document_id": document_id,
            }

        from app.services.knowledge import get_summary_service

        summary_service = get_summary_service(db)

        # Run async summary code in event loop
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(
                summary_service.trigger_document_summary(
                    document_id, user_id, user_name
                )
            )
        finally:
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.close()

        logger.info(f"[Celery Summary] Summary generated for document {document_id}")

        return {
            "status": "success",
            "document_id": document_id,
        }

    except Exception as e:
        logger.error(
            f"[Celery Summary] Error generating summary for document {document_id}: {e}",
            exc_info=True,
        )
        raise self.retry(exc=e)

    finally:
        db.close()


@celery_app.task(
    bind=True,
    name="app.tasks.knowledge_tasks.update_kb_summary",
    max_retries=2,
    default_retry_delay=30,
)
def update_kb_summary_task(
    self,
    knowledge_base_id: int,
    user_id: int,
    user_name: str,
):
    """
    Celery task for updating knowledge base summary.

    This is typically triggered after document deletion to update the KB summary.

    Args:
        knowledge_base_id: Knowledge base ID
        user_id: User ID
        user_name: Username
    """
    logger.info(
        f"[Celery KB Summary] Task started: kb_id={knowledge_base_id}, user_id={user_id}"
    )

    db = SessionLocal()
    try:
        global_summary_enabled = getattr(settings, "SUMMARY_ENABLED", False)
        if not global_summary_enabled:
            logger.info(f"[Celery KB Summary] Skipping: global summary not enabled")
            return {
                "status": "skipped",
                "reason": "global_summary_disabled",
                "knowledge_base_id": knowledge_base_id,
            }

        from app.services.knowledge import get_summary_service

        summary_service = get_summary_service(db)

        # Run async summary code in event loop
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(
                summary_service.trigger_kb_summary(
                    knowledge_base_id, user_id, user_name
                )
            )
        finally:
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.close()

        logger.info(
            f"[Celery KB Summary] Summary updated for knowledge base {knowledge_base_id}"
        )

        return {
            "status": "success",
            "knowledge_base_id": knowledge_base_id,
        }

    except Exception as e:
        logger.error(
            f"[Celery KB Summary] Error updating KB summary {knowledge_base_id}: {e}",
            exc_info=True,
        )
        raise self.retry(exc=e)

    finally:
        db.close()


@celery_app.task(name="app.tasks.knowledge_tasks.scan_stale_index_tasks")
@trace_sync(tracer_name="knowledge.tasks")
def scan_stale_index_tasks():
    """Scan in-flight indexing states and mark stale ones as FAILED.

    This is the safety net for scenarios where converter/indexing workers
    crash, timeout, or become unreachable. Without this scan, documents
    stay in CONVERTING/INDEXING/QUEUED indefinitely.

    Include documents that have never completed indexing and are therefore
    not yet active for retrieval. Index status, not retrieval activation,
    identifies an attempt that needs timeout recovery.

    Idempotency: mark_document_index_failed uses WHERE generation=N AND
    status IN (ACTIVE), so normally completed documents are unaffected.
    """
    from app.models.knowledge import (
        INDEX_SUBMISSION_KEY,
        DocumentIndexStatus,
        KnowledgeDocument,
    )
    from app.services.knowledge.index_lease import missing_index_leases
    from app.services.knowledge.index_state_machine import (
        _get_active_index_stale_reason_for,
        mark_document_index_failed,
    )

    with SessionLocal() as db:
        active_docs = (
            db.query(
                KnowledgeDocument.id,
                KnowledgeDocument.index_generation,
                KnowledgeDocument.index_status,
                KnowledgeDocument.updated_at,
                case(
                    (
                        KnowledgeDocument.index_status == DocumentIndexStatus.INDEXING,
                        KnowledgeDocument.source_config[
                            INDEX_SUBMISSION_KEY
                        ].as_string(),
                    )
                ),
            )
            .filter(
                KnowledgeDocument.index_status.in_(
                    [
                        DocumentIndexStatus.QUEUED,
                        DocumentIndexStatus.PENDING_CONVERSION,
                        DocumentIndexStatus.CONVERTING,
                        DocumentIndexStatus.INDEXING,
                    ]
                )
            )
            .all()
        )

    indexing_attempts = [
        (doc_id, generation, submission_id)
        for doc_id, generation, status, _, submission_id in active_docs
        if status == DocumentIndexStatus.INDEXING
    ]
    try:
        expired = missing_index_leases(indexing_attempts)
    except RedisError:
        logger.warning(
            "[StaleScanner] Redis unavailable; skipping %d indexing attempts",
            len(indexing_attempts),
        )
        expired = set()

    marked_count = 0
    with SessionLocal() as db:
        for doc_id, generation, index_status, updated_at, submission_id in active_docs:
            expired_lease = index_status == DocumentIndexStatus.INDEXING
            if expired_lease and (doc_id, generation, submission_id) not in expired:
                continue
            stale_reason = (
                "stale_indexing"
                if expired_lease
                else _get_active_index_stale_reason_for(index_status, updated_at)
            )
            if stale_reason is not None:
                finalized = mark_document_index_failed(
                    db=db,
                    document_id=doc_id,
                    generation=generation,
                    error=_build_stale_processing_error(
                        index_status,
                        generation=generation,
                    ),
                    require_stale=True,
                    expired_index_lease=expired_lease,
                    expected_submission_id=submission_id,
                )
                if finalized:
                    marked_count += 1
                    logger.info(
                        f"[StaleScanner] Marked document {doc_id} as FAILED, "
                        f"reason={stale_reason}, status_was={index_status}"
                    )

    _republish_pending_web_index_recoveries()

    logger.info(
        f"[StaleScanner] Scan complete, marked {marked_count} documents as FAILED"
    )
    return {"marked_count": marked_count, "scanned_count": len(active_docs)}


WEB_INDEX_RECOVERY_BATCH_SIZE = 200


def _republish_pending_web_index_recoveries() -> None:
    from app.models.knowledge import KnowledgeDocument
    from app.tasks.web_auto_update_tasks import enqueue_web_index_recovery

    with SessionLocal() as db:
        pending = (
            db.query(KnowledgeDocument.id, KnowledgeDocument.index_generation)
            .filter(KnowledgeDocument.web_index_recovery_ready == true())
            .order_by(KnowledgeDocument.updated_at, KnowledgeDocument.id)
            .limit(WEB_INDEX_RECOVERY_BATCH_SIZE)
            .all()
        )
    published = []
    for doc_id, generation in pending:
        if not enqueue_web_index_recovery(doc_id, generation):
            break
        published.append((doc_id, generation))
    if not published:
        return

    # Rotate successful deliveries behind older pending work until a worker
    # claims them. Do not touch active attempts or a newer failure.
    with SessionLocal() as db:
        db.query(KnowledgeDocument).filter(
            KnowledgeDocument.web_index_recovery_ready == true(),
            tuple_(KnowledgeDocument.id, KnowledgeDocument.index_generation).in_(
                published
            ),
        ).update({KnowledgeDocument.updated_at: func.now()}, synchronize_session=False)
        db.commit()


@celery_app.task(name="app.tasks.knowledge_tasks.cleanup_knowledge_attachment_orphans")
@trace_sync(
    span_name="knowledge.cleanup_attachment_orphans",
    tracer_name="knowledge.tasks",
)
def cleanup_knowledge_attachment_orphans_task() -> dict[str, object]:
    """Reap aged attachments explicitly owned by external Wiki sync."""
    from app.services.knowledge.attachment_cleanup import (
        cleanup_orphaned_knowledge_attachments,
    )

    with distributed_lock.acquire_context(
        "knowledge-attachment-orphan-cleanup",
        expire_seconds=max(
            60,
            settings.KNOWLEDGE_ATTACHMENT_ORPHAN_SCAN_INTERVAL_SECONDS,
        ),
    ) as acquired:
        if not acquired:
            return {"status": "locked"}
        with SessionLocal() as db:
            report = cleanup_orphaned_knowledge_attachments(
                db,
                retention_hours=(settings.KNOWLEDGE_ATTACHMENT_ORPHAN_RETENTION_HOURS),
                batch_size=settings.KNOWLEDGE_ATTACHMENT_ORPHAN_SCAN_BATCH_SIZE,
            )
    logger.info("[Knowledge] Attachment orphan cleanup: %s", report.as_dict())
    return {"status": "completed", **report.as_dict()}
