# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Apply Knowledge Runtime updates to the current document index attempt."""

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from redis.exceptions import RedisError
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.config import settings
from app.models.knowledge import DocumentIndexStatus
from app.services.auth.internal_service_token import verify_internal_service_token
from app.services.knowledge.index_lease import renew_index_lease
from app.services.knowledge.index_state_machine import (
    lock_index_document,
    mark_document_index_failed,
    mark_document_index_succeeded,
    read_index_heartbeat,
    update_running_index,
)
from app.services.knowledge.processing_errors import map_indexing_exception
from app.services.rag.remote_gateway import RemoteRagGatewayError
from shared.knowledge_contracts.retrieval_scope import (
    INDEX_GENERATION_CAPABILITY_HEADER,
)
from shared.models.knowledge_runtime_protocol import RemoteIndexUpdate
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(verify_internal_service_token)])


@router.post("/rag/index/{document_id}/state", status_code=204)
@trace_sync("knowledge.index.runtime_callback")
def index_callback(
    document_id: int,
    update: RemoteIndexUpdate,
    db: Session = Depends(get_db),
    generation_capability: Annotated[
        str | None, Header(alias=INDEX_GENERATION_CAPABILITY_HEADER)
    ] = None,
) -> Response:
    if update.event in {"heartbeat", "check", "replace"}:
        if update.event == "heartbeat":
            outcome, submission_id = read_index_heartbeat(
                db, document_id, update.generation
            )
        else:
            outcome = update_running_index(
                db,
                document_id,
                update.generation,
                update.event,
                generation_supported=generation_capability == "1",
            )
        if outcome == "document_not_found":
            raise HTTPException(404, detail=outcome)
        if outcome != "active":
            raise HTTPException(409, detail=outcome)
        if update.event == "heartbeat":
            db.rollback()
            try:
                renewed = renew_index_lease(
                    document_id, update.generation, submission_id
                )
            except RedisError as exc:
                raise HTTPException(503, detail="index_lease_unavailable") from exc
            if not renewed:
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

    if update.event == "failure":
        error = update.error
        exc = RemoteRagGatewayError(
            error.message if error else "Document indexing failed",
            code=error.code if error else "indexing_failed",
            details=error.details if error else None,
        )
        mark_document_index_failed(
            db,
            document_id,
            update.generation,
            error=map_indexing_exception(exc, generation=update.generation),
            locked_document=document,
        )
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
