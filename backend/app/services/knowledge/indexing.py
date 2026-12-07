# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Knowledge Base Indexing Service - Shared logic for RAG document indexing.

This module provides the core indexing functionality used by both:
- REST API (via BackgroundTasks or Celery)
- MCP Tools (via Celery)
- Celery Tasks

By centralizing the indexing logic here, we:
1. Eliminate circular imports between endpoints, orchestrator, and tasks
2. Provide a single source of truth for indexing logic
3. Make it easy to switch between BackgroundTasks and Celery

Key concepts:
- KnowledgeBaseIndexInfo: Container for KB-related indexing metadata
- RAGIndexingParams: Parameters needed for scheduling RAG indexing
- run_document_indexing: Prepare and submit an indexing attempt to Runtime
"""

import asyncio
import logging
from dataclasses import dataclass
from typing import Any, Optional

from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.subtask_context import ContextType, SubtaskContext
from app.schemas.rag import SplitterConfig
from app.services.knowledge.index_runtime import (
    KnowledgeBaseIndexInfo,
    build_kb_index_info,
    get_kb_index_info,
    resolve_kb_index_info,
)
from app.services.knowledge.splitter_config import (
    SplitterConfigModel,
    normalize_runtime_splitter_config,
    serialize_splitter_config,
)
from app.services.rag.gateway_factory import get_rag_gateway
from app.services.rag.runtime_resolver import RagRuntimeResolver
from shared.telemetry import add_span_event

logger = logging.getLogger(__name__)
runtime_resolver = RagRuntimeResolver()

# Excel file size limit for RAG indexing (2MB)
EXCEL_FILE_SIZE_LIMIT = 2 * 1024 * 1024  # 2MB in bytes
EXCEL_EXTENSIONS = frozenset({".xls", ".xlsx"})


@dataclass
class RAGIndexingParams:
    """Parameters for scheduling RAG document indexing."""

    knowledge_base_id: str
    attachment_id: int
    document_id: int
    retriever_name: str
    retriever_namespace: str
    embedding_model_name: str
    embedding_model_namespace: str
    user_id: int
    user_name: str
    splitter_config: Optional[SplitterConfig]
    kb_index_info: KnowledgeBaseIndexInfo


@dataclass
class _IndexingPreparation:
    runtime_spec: Any | None
    skip_result: dict | None
    gateway: Any | None = None


def normalize_document_extension(file_extension: Optional[str]) -> str:
    """Normalize a document extension for indexing checks."""
    ext = (file_extension or "").strip().lower()
    if not ext:
        return ""
    if not ext.startswith("."):
        return f".{ext}"
    return ext


def get_rag_indexing_skip_reason(
    file_extension: Optional[str],
    file_size: Optional[int] = None,
) -> Optional[str]:
    """Return the reason why a document should skip RAG indexing, if any.

    Args:
        file_extension: The file extension (e.g., ".xlsx", "pdf")
        file_size: The file size in bytes (optional, used for Excel file size check)

    Returns:
        A string describing the reason to skip indexing, or None if indexing is allowed
    """
    normalized_extension = normalize_document_extension(file_extension)

    # Check Excel file size limit (2MB)
    if normalized_extension in EXCEL_EXTENSIONS:
        if file_size is not None and file_size > EXCEL_FILE_SIZE_LIMIT:
            size_mb = file_size / (1024 * 1024)
            limit_mb = EXCEL_FILE_SIZE_LIMIT / (1024 * 1024)
            # Return error code with parameters for i18n support
            # Format: EXCEL_FILE_SIZE_EXCEEDED|extension|limit|size
            return f"EXCEL_FILE_SIZE_EXCEEDED|{normalized_extension}|{limit_mb:.0f}|{size_mb:.2f}"

    return None


def _serialize_splitter_config(
    splitter_config: Optional[SplitterConfig],
    splitter_config_dict: Optional[dict],
) -> Optional[dict]:
    """Normalize splitter config to a plain dict for runtime spec transport."""
    raw_config: dict | SplitterConfigModel | None
    if splitter_config_dict is not None:
        raw_config = splitter_config_dict
    else:
        raw_config = splitter_config

    normalized = normalize_runtime_splitter_config(raw_config)
    return serialize_splitter_config(normalized)


def extract_rag_config_from_knowledge_base(
    db: Session, knowledge_base: Kind, current_user_id: int
) -> Optional[RAGIndexingParams]:
    """
    Extract RAG indexing configuration from a knowledge base.

    Returns None if the knowledge base doesn't have complete RAG configuration.
    Otherwise returns a dict with all configuration values needed for indexing.

    Args:
        db: Database session
        knowledge_base: The knowledge base Kind object
        current_user_id: The current user's ID for determining index owner

    Returns:
        RAGIndexingParams with extracted config, or None if incomplete config
    """
    spec = (knowledge_base.json or {}).get("spec", {})
    retrieval_config = spec.get("retrievalConfig")

    logger.debug(
        f"[Indexing] KB {knowledge_base.id}: retrievalConfig = {retrieval_config}"
    )

    if not retrieval_config:
        logger.warning(
            f"[Indexing] KB {knowledge_base.id}: No retrievalConfig found in spec"
        )
        return None

    retriever_name = retrieval_config.get("retriever_name")
    retriever_namespace = retrieval_config.get("retriever_namespace", "default")
    embedding_config = retrieval_config.get("embedding_config")

    logger.debug(
        f"[Indexing] KB {knowledge_base.id}: retriever_name={retriever_name}, "
        f"retriever_namespace={retriever_namespace}, embedding_config={embedding_config}"
    )

    if not retriever_name or not embedding_config:
        logger.warning(
            f"[Indexing] KB {knowledge_base.id}: Missing retriever_name or embedding_config. "
            f"retriever_name={retriever_name}, embedding_config={embedding_config}"
        )
        return None

    embedding_model_name = embedding_config.get("model_name")
    embedding_model_namespace = embedding_config.get("model_namespace", "default")

    if not embedding_model_name:
        logger.warning(
            f"[Indexing] KB {knowledge_base.id}: Missing embedding model_name. "
            f"embedding_config={embedding_config}"
        )
        return None

    kb_index_info = build_kb_index_info(
        db=db,
        knowledge_base=knowledge_base,
        current_user_id=current_user_id,
    )

    # Return partial params - document-specific fields will be filled by caller
    return RAGIndexingParams(
        knowledge_base_id="",  # To be filled by caller
        attachment_id=0,  # To be filled by caller
        document_id=0,  # To be filled by caller
        retriever_name=retriever_name,
        retriever_namespace=retriever_namespace,
        embedding_model_name=embedding_model_name,
        embedding_model_namespace=embedding_model_namespace,
        user_id=current_user_id,
        user_name="",  # To be filled by caller
        splitter_config=None,  # To be filled by caller
        kb_index_info=kb_index_info,
    )


def _prepare_indexing_runtime(
    *,
    db: Session,
    knowledge_base_id: str,
    attachment_id: int,
    retriever_name: str,
    retriever_namespace: str,
    embedding_model_name: str,
    embedding_model_namespace: str,
    user_id: int,
    user_name: str,
    splitter_config: Optional[SplitterConfig],
    splitter_config_dict: Optional[dict],
    document_id: Optional[int],
    kb_index_info: Optional[KnowledgeBaseIndexInfo],
    caller_user_id: int | None,
    publication_generation: int | None,
) -> _IndexingPreparation:
    file_extension = None
    file_size = None
    document = None

    if document_id is not None:
        from app.models.knowledge import KnowledgeDocument

        document = (
            db.query(KnowledgeDocument)
            .filter(KnowledgeDocument.id == document_id)
            .first()
        )
        if document:
            file_extension = document.file_extension
            file_size = document.file_size
    elif attachment_id:
        attachment = (
            db.query(SubtaskContext)
            .filter(
                SubtaskContext.id == attachment_id,
                SubtaskContext.context_type == ContextType.ATTACHMENT.value,
            )
            .first()
        )
        if attachment:
            file_extension = attachment.file_extension
            file_size = attachment.file_size

    if publication_generation is not None:
        from app.services.knowledge.web_publication import candidate_for

        candidate = (
            candidate_for(document, publication_generation) if document else None
        )
        if (
            not candidate
            or candidate.get("draft")
            or candidate.get("attachment_id") != attachment_id
        ):
            raise ValueError("Web index candidate was superseded")
        file_extension = "md"
        file_size = candidate["file_size"]

    skip_reason = get_rag_indexing_skip_reason(file_extension, file_size)
    if skip_reason:
        logger.info(
            f"[Indexing] Skipping: kb_id={knowledge_base_id}, "
            f"document_id={document_id}, attachment_id={attachment_id}, "
            f"reason={skip_reason}"
        )
        add_span_event(
            "rag.indexing.skipped",
            {
                "kb_id": str(knowledge_base_id),
                "document_id": str(document_id),
                "attachment_id": str(attachment_id),
                "reason": skip_reason,
            },
        )
        return _IndexingPreparation(
            runtime_spec=None,
            skip_result={
                "status": "skipped",
                "reason": skip_reason,
                "document_id": document_id,
                "knowledge_base_id": knowledge_base_id,
                "indexed_count": 0,
                "index_name": None,
            },
        )

    kb_info = resolve_kb_index_info(
        db=db,
        knowledge_base_id=knowledge_base_id,
        user_id=user_id,
        kb_index_info=kb_index_info,
    )
    add_span_event(
        "rag.indexing.kb_info.resolved",
        {
            "kb_id": str(knowledge_base_id),
            "index_owner_user_id": str(kb_info.index_owner_user_id),
            "summary_enabled": str(kb_info.summary_enabled),
        },
    )

    index_gateway = get_rag_gateway()
    runtime_spec = runtime_resolver.build_index_runtime_spec(
        db=db,
        knowledge_base_id=knowledge_base_id,
        attachment_id=attachment_id,
        retriever_name=retriever_name,
        retriever_namespace=retriever_namespace,
        embedding_model_name=embedding_model_name,
        embedding_model_namespace=embedding_model_namespace,
        user_id=user_id,
        user_name=user_name,
        caller_user_id=caller_user_id,
        document_id=document_id,
        splitter_config_dict=_serialize_splitter_config(
            splitter_config=splitter_config,
            splitter_config_dict=splitter_config_dict,
        ),
        kb_index_info=kb_info,
    )

    return _IndexingPreparation(
        runtime_spec=runtime_spec,
        skip_result=None,
        gateway=index_gateway,
    )


def run_document_indexing(
    knowledge_base_id: str,
    attachment_id: int,
    retriever_name: str,
    retriever_namespace: str,
    embedding_model_name: str,
    embedding_model_namespace: str,
    user_id: int,
    user_name: str,
    splitter_config: Optional[SplitterConfig] = None,
    splitter_config_dict: Optional[dict] = None,
    document_id: Optional[int] = None,
    kb_index_info: Optional[KnowledgeBaseIndexInfo] = None,
    trigger_summary: bool = True,
    db: Optional[Session] = None,
    caller_user_id: int | None = None,
    generation: int = 0,
    trigger: str = "upload",
    publication_generation: int | None = None,
    submission_id: str | None = None,
) -> dict:
    """Prepare an authorized reference and submit the document to Runtime."""
    own_session = db is None
    if own_session:
        db = SessionLocal()

    try:
        preparation = _prepare_indexing_runtime(
            db=db,
            knowledge_base_id=knowledge_base_id,
            attachment_id=attachment_id,
            retriever_name=retriever_name,
            retriever_namespace=retriever_namespace,
            embedding_model_name=embedding_model_name,
            embedding_model_namespace=embedding_model_namespace,
            user_id=user_id,
            user_name=user_name,
            document_id=document_id,
            splitter_config=splitter_config,
            splitter_config_dict=splitter_config_dict,
            kb_index_info=kb_index_info,
            caller_user_id=caller_user_id,
            publication_generation=publication_generation,
        )
    finally:
        if own_session:
            db.close()
            logger.debug(
                f"[Indexing] Closed database session: kb_id={knowledge_base_id}, "
                f"document_id={document_id}"
            )

    if preparation.skip_result:
        return preparation.skip_result

    spec = preparation.runtime_spec.model_copy(
        update={
            "generation": generation,
            "index_generation": publication_generation,
            "submission_id": submission_id,
            "trigger_summary": trigger_summary,
            "trigger": trigger,
        }
    )
    return asyncio.run(preparation.gateway.index_document(spec, db=None))
