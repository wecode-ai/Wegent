# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Stage an indexed web document without overwriting its published attachment."""

from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import KnowledgeDocument
from app.models.user import User
from app.services.context import context_service
from app.services.knowledge.external_refresh_snapshot import (
    stage_external_refresh_attachment,
)
from app.services.knowledge.index_state_machine import (
    mark_document_index_enqueue_failed,
    prepare_web_refresh_enqueue,
)

CHECK_KEY = "web_auto_update"


def record_web_check(document: KnowledgeDocument, error: str | None) -> None:
    config = dict(document.source_config or {})
    config[CHECK_KEY] = {
        "last_checked_at": datetime.now(timezone.utc).isoformat(),
        "last_error": error,
    }
    document.source_config = config


def stage_and_enqueue_web_refresh(
    db: Session,
    document: KnowledgeDocument,
    kb: Kind,
    user: User,
    body: bytes,
    *,
    caller_user_id: int | None = None,
    trigger_summary: bool = False,
    page_metadata: dict[str, str | None] | None = None,
) -> str:
    from app.services.knowledge.orchestrator import knowledge_orchestrator

    decision = prepare_web_refresh_enqueue(db, document.id, document.index_generation)
    if not decision.should_enqueue or decision.generation is None:
        return decision.reason
    generation = decision.generation
    replacement, _ = context_service.upload_attachment(
        db,
        user_id=document.user_id,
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
        web_page_metadata=page_metadata,
    ):
        raise RuntimeError("The web refresh reservation lost its attachment snapshot")
    config.pop("converted_attachment_id", None)
    document.source_config = config
    document.attachment_id = replacement.id
    document.file_extension = "md"
    document.file_size = len(body)
    if caller_user_id is None:
        record_web_check(document, None)
    db.commit()
    try:
        result = knowledge_orchestrator._schedule_indexing_celery(
            db,
            kb,
            document,
            user,
            caller_user_id=caller_user_id,
            prepared_index=decision,
            trigger_summary=trigger_summary,
            trigger="web_auto_update" if caller_user_id is None else "web_refresh",
        )
    except Exception:
        db.rollback()
        mark_document_index_enqueue_failed(db, document.id, generation)
        raise
    if not result["scheduled"]:
        mark_document_index_enqueue_failed(db, document.id, generation)
        return result["reason"]
    return "scheduled"
