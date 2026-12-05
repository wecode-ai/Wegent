# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Receive results from a knowledge Runtime index attempt."""

import logging
from typing import Literal

from sqlalchemy.orm import Session, defer, lazyload

from app.core.async_utils import run_in_threadpool_with_cleanup
from app.core.cache import cache_manager
from app.core.config import settings
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.services.knowledge.index_runtime import get_kb_index_info
from app.services.knowledge.index_state_machine import (
    mark_document_index_failed,
    mark_document_index_succeeded,
)
from app.services.knowledge.processing_errors import map_indexing_exception
from app.services.rag.remote_gateway import RemoteRagGatewayError
from shared.knowledge_contracts.index_execution import index_heartbeat_key
from shared.models import RemoteIndexResult, RemoteIndexSuccess
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)

IndexResultOutcome = Literal["applied", "duplicate", "missing", "superseded"]


def commit_runtime_index_result(
    db: Session, callback: RemoteIndexResult
) -> IndexResultOutcome:
    """Resolve and finalize the current attempt under the document row lock."""
    document_id = callback.document_id
    generation = callback.generation
    document = (
        db.query(KnowledgeDocument)
        .options(
            defer(KnowledgeDocument.chunks),  # type: ignore[arg-type]
            lazyload(KnowledgeDocument.external_source),
        )
        .filter(KnowledgeDocument.id == document_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if document is None:
        db.rollback()
        return "missing"
    if (
        document.kind_id != callback.knowledge_base_id
        or document.index_generation != generation
    ):
        db.rollback()
        return "superseded"

    result = callback.result
    # A failed external refresh can restore a previously successful index.
    if document.index_status == result.status or (
        result.status == "failed"
        and document.index_status == DocumentIndexStatus.SUCCESS
    ):
        db.rollback()
        return "duplicate"
    if document.index_status != DocumentIndexStatus.INDEXING:
        db.rollback()
        return "superseded"

    if isinstance(result, RemoteIndexSuccess):
        applied = mark_document_index_succeeded(
            db,
            document_id,
            generation,
            chunks=result.chunks_data,
            chunk_storage_enabled=settings.CHUNK_STORAGE_ENABLED,
            locked_document=document,
        )
    else:
        applied = mark_document_index_failed(
            db,
            document_id,
            generation,
            error=map_indexing_exception(
                RemoteRagGatewayError(
                    result.error_code or "indexing_failed",
                    code=result.error_code or "indexing_failed",
                    details={"model": result.error_model},
                ),
                generation=generation,
            ),
            locked_document=document,
        )

    db.rollback()
    return "applied" if applied else "superseded"


def _enqueue_summary(db: Session, callback: RemoteIndexResult) -> None:
    from app.tasks.knowledge_tasks import _enqueue_document_summary_task

    summary = callback.summary
    if not settings.SUMMARY_ENABLED or summary is None:
        return
    try:
        kb_info = get_kb_index_info(
            db,
            knowledge_base_id=str(callback.knowledge_base_id),
            current_user_id=summary.user_id,
        )
        db.rollback()
        if kb_info.summary_enabled:
            _enqueue_document_summary_task(
                document_id=callback.document_id,
                user_id=summary.user_id,
                user_name=summary.user_name,
            )
    except Exception:
        logger.exception(
            "Failed to prepare summary for document %s", callback.document_id
        )


@trace_async("knowledge.index_result")
async def process_runtime_index_result(
    db: Session, callback: RemoteIndexResult
) -> IndexResultOutcome:
    outcome = await run_in_threadpool_with_cleanup(
        commit_runtime_index_result, db, callback
    )
    if outcome in {"missing", "superseded"}:
        return outcome
    await cache_manager.delete(
        index_heartbeat_key(callback.document_id, callback.generation)
    )
    if outcome == "duplicate":
        return outcome

    logger.info(
        "Committed document index result: kb_id=%s document_id=%s generation=%s status=%s indexed_count=%s",
        callback.knowledge_base_id,
        callback.document_id,
        callback.generation,
        callback.result.status,
        getattr(callback.result, "indexed_count", 0),
    )
    if isinstance(callback.result, RemoteIndexSuccess) and callback.summary is not None:
        await run_in_threadpool_with_cleanup(_enqueue_summary, db, callback)
    return outcome
