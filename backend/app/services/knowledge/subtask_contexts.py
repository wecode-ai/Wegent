# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Knowledge references and tool results stored on user subtasks."""

import logging
from typing import Any, Dict, List, Optional

from sqlalchemy.orm import Session

from app.models.subtask_context import (
    ContextStatus,
    ContextType,
    InjectionMode,
    SubtaskContext,
)
from app.schemas.subtask_context import KnowledgeBaseContextCreate
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)


def _get_context(db: Session, context_id: int) -> Optional[SubtaskContext]:
    return db.query(SubtaskContext).filter(SubtaskContext.id == context_id).first()


def create_knowledge_base_context(
    db: Session,
    user_id: int,
    data: KnowledgeBaseContextCreate,
    subtask_id: int = 0,
) -> SubtaskContext:
    """Create knowledge base context reference."""
    context = SubtaskContext(
        subtask_id=subtask_id,
        user_id=user_id,
        context_type=ContextType.KNOWLEDGE_BASE.value,
        name=data.name,
        status=ContextStatus.READY.value,
        binary_data=b"",  # Empty bytes for NOT NULL constraint
        image_base64="",  # Empty string for NOT NULL constraint
        extracted_text="",  # Empty string for NOT NULL constraint (will be filled by RAG)
        error_message="",  # Empty string for NOT NULL constraint
        type_data={
            "knowledge_id": data.knowledge_id,
            "document_count": data.document_count,
        },
    )
    db.add(context)
    db.commit()
    db.refresh(context)

    logger.info(
        f"Knowledge base context created: id={context.id}, "
        f"knowledge_id={data.knowledge_id}, name={data.name}"
    )

    return context


@trace_sync(
    span_name="update_knowledge_base_retrieval_result",
    tracer_name="context_service",
)
def update_knowledge_base_retrieval_result(
    db: Session,
    context_id: int,
    extracted_text: str,
    sources: List[Dict[str, Any]],
    injection_mode: str,
    query: str,
    chunks_count: int,
    restricted_mode: bool = False,
) -> Optional[SubtaskContext]:
    """Update knowledge base context with RAG retrieval results."""
    context = _get_context(db, context_id)
    if context is None:
        logger.warning(f"Context {context_id} not found for RAG result update")
        return None

    if context.context_type != ContextType.KNOWLEDGE_BASE.value:
        logger.warning(
            f"Context {context_id} is not a knowledge_base type, skipping RAG update"
        )
        return None

    # For direct_injection mode, don't store extracted_text (save storage space)
    # For rag_retrieval mode, store the extracted text normally
    if injection_mode == InjectionMode.DIRECT_INJECTION.value:
        context.extracted_text = ""
        context.text_length = 0
    else:
        context.extracted_text = extracted_text
        context.text_length = len(extracted_text) if extracted_text else 0

    # Set status based on chunks_count
    if chunks_count > 0:
        context.status = ContextStatus.READY.value
    else:
        context.status = ContextStatus.EMPTY.value

    # Update type_data with rag_result sub-object for better structure
    current_type_data = context.type_data or {}
    existing_rag_result = current_type_data.get("rag_result", {})

    # Increment retrieval_count to track multiple tool calls
    retrieval_count = existing_rag_result.get("retrieval_count", 0) + 1

    # Build rag_result sub-object
    rag_result = {
        "sources": sources,
        "injection_mode": injection_mode,
        "query": query,
        "chunks_count": chunks_count,
        "retrieval_count": retrieval_count,
        "restricted_mode": restricted_mode,
    }

    # Preserve existing fields (like kb_head_result) and update rag_result
    # Note: Flat fields removed to avoid duplication - use rag_result sub-object
    context.type_data = {
        **current_type_data,
        "rag_result": rag_result,
    }

    db.commit()
    db.refresh(context)

    logger.info(
        f"Knowledge base context {context_id} updated with RAG results: "
        f"injection_mode={injection_mode}, chunks_count={chunks_count}, "
        f"status={context.status}, sources_count={len(sources)}, "
        f"retrieval_count={retrieval_count}"
    )

    return context


def mark_knowledge_base_context_failed(
    db: Session,
    context_id: int,
    error_message: str,
) -> Optional[SubtaskContext]:
    """Mark knowledge base context as failed when RAG retrieval fails."""
    context = _get_context(db, context_id)
    if context is None:
        logger.warning(f"Context {context_id} not found for failure marking")
        return None

    context.status = ContextStatus.FAILED.value
    context.error_message = error_message
    db.commit()
    db.refresh(context)

    logger.warning(
        f"Knowledge base context {context_id} marked as failed: {error_message}"
    )

    return context


@trace_sync(
    span_name="update_knowledge_base_kb_head_result",
    tracer_name="context_service",
)
def update_knowledge_base_kb_head_result(
    db: Session,
    context_id: int,
    document_ids: List[int],
    offset: int = 0,
    limit: int = 50000,
) -> Optional[SubtaskContext]:
    """Update knowledge base context with kb_head usage tracking."""
    context = _get_context(db, context_id)
    if context is None:
        logger.warning(f"Context {context_id} not found for kb_head update")
        return None

    if context.context_type != ContextType.KNOWLEDGE_BASE.value:
        logger.warning(
            f"Context {context_id} is not a knowledge_base type, skipping kb_head update"
        )
        return None

    # APPEND mode: preserve existing type_data and only update kb_head fields
    current_type_data = context.type_data or {}
    existing_kb_head_result = current_type_data.get("kb_head_result", {})

    # Increment usage_count
    usage_count = existing_kb_head_result.get("usage_count", 0) + 1

    # Merge document_ids (deduplicate with existing)
    existing_doc_ids = set(existing_kb_head_result.get("document_ids", []))
    existing_doc_ids.update(document_ids)

    # Build kb_head_result sub-object with KbHeadInput params
    kb_head_result = {
        "usage_count": usage_count,
        "document_ids": list(existing_doc_ids),
        "offset": offset,
        "limit": limit,
    }

    # Update type_data (preserve all existing fields like rag_result)
    context.type_data = {
        **current_type_data,
        "kb_head_result": kb_head_result,
    }

    # Update status to READY if it's PENDING or EMPTY
    # EMPTY can occur when RAG retrieval returned 0 chunks
    if context.status in (ContextStatus.PENDING.value, ContextStatus.EMPTY.value):
        context.status = ContextStatus.READY.value

    db.commit()
    db.refresh(context)

    logger.info(
        f"Knowledge base context {context_id} updated with kb_head results: "
        f"usage_count={usage_count}, document_ids={list(existing_doc_ids)}"
    )

    return context


@trace_sync(
    span_name="create_knowledge_base_context_with_result",
    tracer_name="context_service",
)
def create_knowledge_base_context_with_result(
    db: Session,
    subtask_id: int,
    knowledge_id: int,
    user_id: int,
    tool_type: str,
    result_data: Dict[str, Any],
    kb_name: Optional[str] = None,
) -> SubtaskContext:
    """Create new KB context with result data in one operation."""
    # If kb_name not provided, fetch from Kind table
    if not kb_name:
        from app.models.kind import Kind

        kind = db.query(Kind).filter(Kind.id == knowledge_id).first()
        kb_name = kind.name if kind else f"Knowledge Base {knowledge_id}"

    # Build type_data based on tool_type
    type_data: Dict[str, Any] = {
        "knowledge_id": knowledge_id,
        "auto_created": True,  # Mark as auto-created for observability
    }

    # Determine status and extracted_text based on tool_type and result
    if tool_type == "rag":
        # RAG result structure
        rag_result = {
            "sources": result_data.get("sources", []),
            "injection_mode": result_data.get("injection_mode", "rag_retrieval"),
            "query": result_data.get("query", ""),
            "chunks_count": result_data.get("chunks_count", 0),
            "retrieval_count": 1,
            "restricted_mode": result_data.get("restricted_mode", False),
        }
        type_data["rag_result"] = rag_result
        # Note: Flat fields removed to avoid duplication - use rag_result sub-object
        extracted_text = result_data.get("extracted_text", "")
        status = (
            ContextStatus.READY.value
            if rag_result["chunks_count"] > 0
            else ContextStatus.EMPTY.value
        )

    elif tool_type == "kb_head":
        # kb_head result structure
        kb_head_result = {
            "usage_count": 1,
            "document_ids": result_data.get("document_ids", []),
            "offset": result_data.get("offset", 0),
            "limit": result_data.get("limit", 50000),
        }
        type_data["kb_head_result"] = kb_head_result
        extracted_text = ""
        status = ContextStatus.READY.value
    else:
        raise ValueError(f"Unknown tool_type: {tool_type}")

    # Create new context record
    new_context = SubtaskContext(
        subtask_id=subtask_id,
        user_id=user_id,
        context_type=ContextType.KNOWLEDGE_BASE.value,
        name=kb_name,
        status=status,
        type_data=type_data,
        extracted_text=extracted_text,
        text_length=len(extracted_text) if extracted_text else 0,
    )

    db.add(new_context)
    db.commit()
    db.refresh(new_context)

    logger.info(
        f"[context_service] Created KB context with {tool_type} result: "
        f"id={new_context.id}, subtask_id={subtask_id}, kb_id={knowledge_id}, "
        f"auto_created=True, status={status}"
    )

    return new_context


def build_knowledge_base_text_prefix(
    context: SubtaskContext,
) -> Optional[str]:
    """Build a text prefix containing knowledge base retrieval content."""
    if not context.extracted_text:
        return None

    if context.context_type != ContextType.KNOWLEDGE_BASE.value:
        return None

    # Get knowledge base name and sources info
    kb_name = context.name or "Knowledge Base"
    # Use property which handles rag_result sub-object with legacy fallback
    sources = context.sources

    # Build source names list (up to 5 for brevity)
    source_names = [s.get("document_name", "Unknown") for s in sources[:5]]
    if len(sources) > 5:
        source_names.append(f"... and {len(sources) - 5} more")
    sources_str = ", ".join(source_names) if source_names else "N/A"

    # Build the content parts (without XML tags)
    parts = [
        f"[Knowledge Base - {kb_name}]:",
        f"(Sources: {sources_str})",
        context.extracted_text,
    ]

    return "\n".join(parts)


def get_knowledge_base_contexts_by_subtask(
    db: Session,
    subtask_id: int,
) -> List[SubtaskContext]:
    """Get only knowledge base contexts for a subtask."""
    return (
        db.query(SubtaskContext)
        .filter(
            SubtaskContext.subtask_id == subtask_id,
            SubtaskContext.context_type == ContextType.KNOWLEDGE_BASE.value,
            SubtaskContext.status == ContextStatus.READY.value,
        )
        .order_by(SubtaskContext.created_at, SubtaskContext.id)
        .all()
    )


def get_knowledge_base_context_by_subtask_and_kb_id(
    db: Session,
    subtask_id: int,
    knowledge_id: int,
) -> Optional[SubtaskContext]:
    """Get knowledge base context by subtask_id and knowledge_id."""
    contexts_by_kb_id = get_knowledge_base_context_map_by_subtask(
        db=db,
        subtask_id=subtask_id,
        knowledge_ids=[knowledge_id],
    )
    return contexts_by_kb_id.get(knowledge_id)


def get_knowledge_base_context_map_by_subtask(
    db: Session,
    subtask_id: int,
    knowledge_ids: Optional[List[int]] = None,
) -> Dict[int, SubtaskContext]:
    """Get knowledge base contexts for a subtask indexed by knowledge_id."""
    contexts = (
        db.query(SubtaskContext)
        .filter(
            SubtaskContext.subtask_id == subtask_id,
            SubtaskContext.context_type == ContextType.KNOWLEDGE_BASE.value,
        )
        .order_by(SubtaskContext.created_at)
        .all()
    )

    requested_ids = set(knowledge_ids or [])
    contexts_by_kb_id: Dict[int, SubtaskContext] = {}
    for ctx in contexts:
        kb_id = (ctx.type_data or {}).get("knowledge_id")
        if kb_id is None:
            continue
        if requested_ids and kb_id not in requested_ids:
            continue
        contexts_by_kb_id.setdefault(kb_id, ctx)

    return contexts_by_kb_id


def metadata_for_subtasks(
    db: Session,
    subtask_ids: list[int],
) -> List[Dict[str, Any]]:
    """Get knowledge base meta information for all messages in a task."""
    if not subtask_ids:
        return []

    # Get unique knowledge base contexts
    kb_contexts = (
        db.query(SubtaskContext)
        .filter(
            SubtaskContext.subtask_id.in_(subtask_ids),
            SubtaskContext.context_type == ContextType.KNOWLEDGE_BASE.value,
        )
        .all()
    )

    # Deduplicate by knowledge_id
    seen_kb_ids = set()
    kb_meta_list = []
    for ctx in kb_contexts:
        kb_id = ctx.knowledge_id
        if kb_id and kb_id not in seen_kb_ids:
            seen_kb_ids.add(kb_id)
            kb_meta_list.append(
                {
                    "kb_name": ctx.name,
                    "kb_id": kb_id,
                }
            )

    return kb_meta_list
