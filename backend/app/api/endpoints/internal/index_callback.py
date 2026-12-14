# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Apply Knowledge Runtime updates to the current document index attempt."""

import logging

from fastapi import APIRouter, Depends, HTTPException, Response
from redis.exceptions import RedisError
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.config import settings
from app.core.distributed_lock import (
    DistributedLockUnavailableError,
    check_lease_ownership,
)
from app.models.knowledge import (
    INDEX_SUBMISSION_KEY,
    DocumentIndexStatus,
    KnowledgeDocument,
)
from app.services.auth.internal_service_token import verify_internal_service_token
from app.services.knowledge.index_lease import IndexAttemptLease, renew_index_lease
from app.services.knowledge.index_state_machine import (
    lock_index_document,
    mark_document_index_failed,
    mark_document_index_succeeded,
    read_index_heartbeat,
    update_running_index,
)
from app.services.knowledge.processing_errors import map_indexing_exception
from app.services.rag.remote_gateway import RemoteRagGatewayError
from shared.models.knowledge_runtime_protocol import RemoteIndexUpdate
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(verify_internal_service_token)])


@router.post("/rag/index/{document_id}/state", status_code=204)
@trace_sync("knowledge.index.runtime_callback")
def index_callback(
    document_id: int, update: RemoteIndexUpdate, db: Session = Depends(get_db)
) -> Response:
    if update.event in {"heartbeat", "check", "replace"}:
        if update.event == "heartbeat":
            outcome, submission_id = read_index_heartbeat(
                db, document_id, update.generation, submission_id=update.submission_id
            )
        else:
            outcome = update_running_index(
                db,
                document_id,
                update.generation,
                update.event,
                submission_id=update.submission_id,
            )
        if outcome == "document_not_found":
            raise HTTPException(404, detail=outcome)
        if outcome != "active":
            raise HTTPException(409, detail=outcome)
        try:
            if update.event == "heartbeat":
                db.rollback()
                owned = renew_index_lease(document_id, update.generation, submission_id)
            elif update.submission_id is not None:
                owned = IndexAttemptLease(
                    document_id, update.generation, update.submission_id
                ).owned()
            else:
                owned = True
        except RedisError as exc:
            raise HTTPException(503, detail="index_lease_unavailable") from exc
        if not owned:
            raise HTTPException(409, detail="inactive_attempt")
        return Response(status_code=204)

    document = lock_index_document(db, document_id)
    if document is None:
        db.rollback()
        raise HTTPException(404, detail="document_not_found")
    if (
        document.index_generation != update.generation
        or document.index_status != DocumentIndexStatus.INDEXING
    ):
        db.rollback()
        return Response(status_code=204)

    from app.services.knowledge.web_publication import candidate_for

    candidate = candidate_for(document, update.generation)
    versioned = candidate is not None and not candidate.get("draft")
    if versioned != (update.submission_id is not None):
        db.rollback()
        return Response(status_code=204)

    if versioned:
        return _finish_web_candidate(db, document, update)

    if update.event == "failure":
        _mark_failed(db, document, update)
    else:
        kb_id, user_id = document.kind_id, document.user_id
        finalized = mark_document_index_succeeded(
            db,
            document_id,
            update.generation,
            chunks=update.chunks,
            chunk_storage_enabled=settings.CHUNK_STORAGE_ENABLED,
            locked_document=document,
        )
        if finalized and update.trigger_summary and settings.SUMMARY_ENABLED:
            _enqueue_summary(
                db, document_id, kb_id, update.summary_actor_user_id or user_id
            )
    return Response(status_code=204)


def _finish_web_candidate(
    db: Session, document: KnowledgeDocument, update: RemoteIndexUpdate
) -> Response:
    from app.services.knowledge.web_publication import publish_candidate

    submission_id = (document.source_config or {}).get(INDEX_SUBMISSION_KEY)
    if not submission_id or submission_id != update.submission_id:
        db.rollback()
        return Response(status_code=204)

    document_id = document.id
    lease = IndexAttemptLease(document_id, update.generation, submission_id)
    try:
        if update.event == "failure":
            if check_lease_ownership(lease):
                _mark_failed(db, document, update)
            else:
                db.rollback()
        else:
            kb_id, user_id = document.kind_id, document.user_id
            finalized = publish_candidate(
                db,
                document_id=document_id,
                generation=update.generation,
                chunks=update.chunks,
                lease=lease,
                locked_document=document,
            )
            if finalized and update.trigger_summary and settings.SUMMARY_ENABLED:
                _enqueue_summary(
                    db, document_id, kb_id, update.summary_actor_user_id or user_id
                )
    except (DistributedLockUnavailableError, RedisError) as exc:
        db.rollback()
        raise HTTPException(503, detail="index_lease_unavailable") from exc
    return Response(status_code=204)


def _mark_failed(
    db: Session, document: KnowledgeDocument, update: RemoteIndexUpdate
) -> None:
    error = update.error
    exc = RemoteRagGatewayError(
        error.message if error else "Document indexing failed",
        code=error.code if error else "indexing_failed",
        details=error.details if error else None,
    )
    mark_document_index_failed(
        db,
        document.id,
        update.generation,
        error=map_indexing_exception(exc, generation=update.generation),
        locked_document=document,
    )


def _enqueue_summary(db: Session, document_id: int, kb_id: int, user_id: int) -> None:
    from app.models.user import User
    from app.services.knowledge.index_runtime import get_kb_index_info
    from app.tasks.knowledge_tasks import _enqueue_document_summary_task

    try:
        info = get_kb_index_info(
            db=db, knowledge_base_id=str(kb_id), current_user_id=user_id
        )
        if not info.summary_enabled:
            return
        owner_id = info.index_owner_user_id
        user = db.get(User, owner_id)
        if user:
            _enqueue_document_summary_task(
                document_id=document_id,
                user_id=owner_id,
                user_name=user.user_name,
            )
    except Exception:
        logger.exception("Cannot prepare summary for indexed document %d", document_id)
