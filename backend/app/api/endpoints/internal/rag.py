# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Internal RAG API endpoints for chat_shell service.

Provides a simplified RAG retrieval endpoint for chat_shell HTTP mode.
These endpoints are intended for service-to-service communication.
"""

import logging
from datetime import datetime
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.schemas.external_knowledge import ExternalKnowledgeRef
from app.schemas.scope_validation import (
    validate_document_ids as validate_scope_document_ids,
)
from app.services.auth.internal_service_token import verify_internal_service_token
from app.services.knowledge.protected_mediation import (
    ProtectedKnowledgeMediationResponse,
    RestrictedSafeSummaryResult,
    protected_knowledge_mediator,
)
from app.services.knowledge.retrieval_persistence import retrieval_persistence_service
from app.services.rag import direct_injection
from app.services.rag.remote_gateway import RemoteRagGateway, RemoteRagGatewayError
from app.services.rag.reporting import report_retrieval_request
from app.services.rag.rerank import RerankAccessDenied
from app.services.rag.runtime_resolver import RagRuntimeResolver
from app.services.rag.runtime_specs import QueryRuntimeSpec
from app.services.rag.sources import (
    RetrievalContext,
    RetrievalSourceSummary,
    retrieval_source_registry,
)
from shared.models import RetrievalScope, SearchHints
from shared.telemetry.decorators import trace_async

# Constants for document reading pagination
DEFAULT_READ_DOC_LIMIT = 50_000  # Default characters to return
MAX_READ_DOC_LIMIT = 500_000  # Maximum characters allowed per request

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/rag",
    tags=["internal-rag"],
    dependencies=[Depends(verify_internal_service_token)],
)
runtime_resolver = RagRuntimeResolver()


class DirectInjectionRuntimeContext(BaseModel):
    """Runtime context budget for Backend-side direct injection routing."""

    context_window: Optional[int] = Field(
        default=None,
        ge=1,
        description="Model context window used for routing decisions",
    )
    used_context_tokens: int = Field(
        default=0,
        ge=0,
        description="Approximate tokens already consumed by current conversation messages",
    )
    reserved_output_tokens: int = Field(
        default=4096,
        ge=0,
        description="Tokens reserved for the model output",
    )
    context_buffer_ratio: float = Field(
        default=0.1,
        ge=0.0,
        le=1.0,
        description="Extra context ratio reserved as safety buffer",
    )
    max_direct_chunks: int = Field(
        default=500,
        ge=1,
        description="Maximum chunks allowed for direct injection",
    )


class RetrievePersistenceContext(BaseModel):
    """Persistence context for Backend-side SubtaskContext updates."""

    model_config = ConfigDict(extra="forbid")

    user_subtask_id: int = Field(
        ...,
        ge=1,
        description="User subtask ID whose knowledge base context should be updated",
    )


class RetrieveMediationContext(BaseModel):
    """Model identity used by Backend-side protected mediation."""

    current_model_name: Optional[str] = Field(
        default=None,
        description="Current answering model name preferred for protected mediation",
    )
    current_model_namespace: Optional[str] = Field(
        default="default",
        description="Namespace of the current answering model",
    )


class KnowledgeBaseScopePayload(BaseModel):
    """Per-KB scope payload for internal knowledge APIs."""

    knowledge_base_id: int = Field(..., ge=1, description="Knowledge base ID")
    scope_restricted: bool = Field(
        default=False,
        description="Whether this KB is restricted to document_ids.",
    )
    document_ids: list[int] = Field(
        default_factory=list,
        description="Allowed document IDs when scope_restricted is true.",
    )


class InternalRetrieveRequest(BaseModel):
    """Simplified retrieve request for internal use."""

    query: str = Field(..., description="Search query")
    search_hints: SearchHints | None = Field(
        default=None,
        description="Optional retrieval hints for dense rewrite and sparse planning",
    )
    user_id: int = Field(
        ...,
        gt=0,
        strict=True,
        description="Query user identity for retrieval, mediation, and persistence",
    )
    knowledge_base_id: Optional[int] = Field(
        default=None, description="Single knowledge base ID"
    )
    knowledge_base_ids: Optional[list[int]] = Field(
        default=None,
        description="Optional list of knowledge base IDs for all-or-nothing routing",
    )
    max_results: int = Field(default=5, description="Maximum results to return")
    document_ids: Optional[list[int]] = Field(
        default=None,
        description="Optional list of document IDs to filter. Only chunks from these documents will be returned.",
    )
    document_names: Optional[list[str]] = Field(
        default=None,
        description="Optional exact document names to resolve into document IDs before retrieval.",
    )
    knowledge_base_scopes: Optional[list[KnowledgeBaseScopePayload]] = Field(
        default=None,
        description="Optional per-KB access scopes for scoped Responses requests.",
    )
    external_knowledge_refs: Optional[list[ExternalKnowledgeRef]] = Field(
        default=None,
        description="External knowledge source refs for provider-backed retrieval",
    )
    route_mode: Literal["auto", "direct_injection", "rag_retrieval"] = Field(
        default="auto",
        description="Routing mode: auto decides in Backend, direct_injection forces all-chunks, rag_retrieval forces standard retrieval",
    )
    user_name: Optional[str] = Field(
        default=None,
        description="User name for placeholder replacement in embedding headers",
    )
    runtime_context: Optional[DirectInjectionRuntimeContext] = Field(
        default=None,
        description="Runtime context budget used by Backend to decide whether direct injection still fits after accounting for the current conversation state",
    )
    persistence_context: Optional[RetrievePersistenceContext] = Field(
        default=None,
        description="Optional SubtaskContext persistence metadata handled entirely in Backend",
    )
    restricted_mode: bool = Field(
        default=False,
        description=(
            "Whether the retrieval runs in restricted search-only mode. "
            "Independent of the optional persistence metadata."
        ),
    )

    @field_validator("document_ids")
    @classmethod
    def validate_document_ids(cls, value: Optional[list[int]]) -> Optional[list[int]]:
        return validate_scope_document_ids(value)

    mediation_context: Optional[RetrieveMediationContext] = Field(
        default=None,
        description="Optional model identity used by Backend restricted mediation",
    )

    @model_validator(mode="after")
    def validate_knowledge_base_targets(self):
        """Require at least one KB target and normalize single-id requests."""
        if (
            self.knowledge_base_id is None
            and not self.knowledge_base_ids
            and not self.knowledge_base_scopes
            and not self.external_knowledge_refs
        ):
            raise ValueError(
                "knowledge_base_id, knowledge_base_ids, knowledge_base_scopes, "
                "or external_knowledge_refs is required"
            )
        return self


def _is_none(value: object) -> bool:
    return value is None


class RetrieveRecord(BaseModel):
    """Single retrieval result record."""

    content: str
    rerank_rank: Optional[int] = Field(default=None, exclude_if=_is_none)
    score: Optional[float] = None
    title: str
    metadata: Optional[dict] = None
    knowledge_base_id: Optional[int] = None
    document_id: Optional[int] = None
    source_type: Optional[str] = Field(
        default=None,
        exclude_if=_is_none,
    )
    source_id: Optional[str] = Field(
        default=None,
        exclude_if=_is_none,
    )
    source_uri: Optional[str] = Field(
        default=None,
        exclude_if=_is_none,
    )
    source_name: Optional[str] = Field(
        default=None,
        exclude_if=_is_none,
    )


class InternalRetrieveResponse(BaseModel):
    """Response from internal retrieve endpoint."""

    mode: Literal["direct_injection", "rag_retrieval"]
    records: list[RetrieveRecord]
    total: int
    total_estimated_tokens: int = 0
    message: Optional[str] = None
    source_summaries: Optional[list[RetrievalSourceSummary]] = Field(
        default=None,
        exclude_if=_is_none,
    )


class MixedRestrictedRetrieveResponse(BaseModel):
    """Response for restricted internal KB plus ordinary external retrieval."""

    mode: Literal["mixed_restricted_retrieval"] = "mixed_restricted_retrieval"
    retrieval_mode: Literal["direct_injection", "rag_retrieval"]
    restricted_safe_summary: RestrictedSafeSummaryResult
    answer_contract: str
    message: str
    total: int
    total_estimated_tokens: int = 0
    external_records: list[RetrieveRecord]
    source_summaries: Optional[list[RetrievalSourceSummary]] = Field(
        default=None,
        exclude_if=_is_none,
    )


def _to_retrieve_record(record: dict) -> RetrieveRecord:
    """Normalize raw retrieval records into the internal response schema."""
    return RetrieveRecord(
        content=record.get("content", ""),
        rerank_rank=record.get("rerank_rank"),
        score=record.get("score"),
        title=record.get("title", "Unknown"),
        metadata=record.get("metadata"),
        knowledge_base_id=record.get("knowledge_base_id"),
        document_id=record.get("document_id"),
        source_type=record.get("source_type"),
        source_id=record.get("source_id"),
        source_uri=record.get("source_uri"),
        source_name=record.get("source_name"),
    )


def _retrieve_record_content(record: dict | RetrieveRecord) -> str:
    """Read content from raw dict or normalized retrieve record."""
    if isinstance(record, RetrieveRecord):
        return record.content
    return str(record.get("content") or "")


def _mediation_field(
    response: ProtectedKnowledgeMediationResponse | dict,
    field_name: str,
) -> Any:
    """Read a mediation response field from model or test double dict."""
    if isinstance(response, dict):
        return response.get(field_name)
    return getattr(response, field_name)


def _resolve_document_names(
    db: Session,
    knowledge_base_ids: list[int],
    document_names: list[str],
) -> list[int]:
    """Resolve exact document names into document IDs within KB scope."""
    from app.services.knowledge import KnowledgeService

    return KnowledgeService.resolve_document_ids_by_names(
        db=db,
        knowledge_base_ids=knowledge_base_ids,
        document_names=document_names,
    )


def _scope_kb_ids(scopes: list[KnowledgeBaseScopePayload]) -> list[int]:
    """Return KB IDs from scope payloads preserving order."""
    return list(dict.fromkeys(scope.knowledge_base_id for scope in scopes))


def _external_ref_source_ids(refs: list[ExternalKnowledgeRef]) -> list[str]:
    """Return explicit source IDs from external refs."""
    return [ref.id for ref in refs if ref.id]


def _group_external_refs_by_provider(
    refs: list[ExternalKnowledgeRef],
) -> dict[str, list[ExternalKnowledgeRef]]:
    """Group external refs by provider while preserving provider order."""
    refs_by_provider: dict[str, list[ExternalKnowledgeRef]] = {}
    for ref in refs:
        refs_by_provider.setdefault(ref.provider, []).append(ref)
    return refs_by_provider


def _ignored_external_summary(
    provider_name: str,
    refs: list[ExternalKnowledgeRef],
) -> RetrievalSourceSummary | None:
    """Build an ignored summary for explicit external refs."""
    source_ids = _external_ref_source_ids(refs)
    if not source_ids:
        return None
    return RetrievalSourceSummary(
        provider=provider_name,
        searched_source_ids=[],
        ignored_source_ids=source_ids,
    )


def _external_retrieval_context(request: InternalRetrieveRequest) -> RetrievalContext:
    """Build provider context from the validated query identity."""
    return RetrievalContext(user_id=request.user_id, user_name=request.user_name)


async def _retrieve_external_sources(
    request: InternalRetrieveRequest,
) -> tuple[list[RetrieveRecord], list[RetrievalSourceSummary]]:
    """Retrieve from registered external providers with per-provider isolation."""
    refs = request.external_knowledge_refs or []
    if not refs:
        return [], []

    external_records: list[RetrieveRecord] = []
    source_summaries: list[RetrievalSourceSummary] = []
    ctx = _external_retrieval_context(request)

    for provider_name, provider_refs in _group_external_refs_by_provider(refs).items():
        provider = retrieval_source_registry.get(provider_name)
        if provider is None:
            logger.warning(
                "[internal_rag] External retrieval provider is not registered: %s",
                provider_name,
            )
            summary = _ignored_external_summary(provider_name, provider_refs)
            if summary is not None:
                source_summaries.append(summary)
            continue

        try:
            result = await provider.retrieve(request.query, provider_refs, ctx)
        except Exception:
            logger.warning(
                "[internal_rag] External retrieval provider failed: %s",
                provider_name,
                exc_info=True,
            )
            summary = _ignored_external_summary(provider_name, provider_refs)
            if summary is not None:
                source_summaries.append(summary)
            continue

        external_records.extend(result.records)
        if result.summary is not None:
            source_summaries.append(result.summary)
        for warning in result.warnings:
            logger.warning(
                "[internal_rag] External retrieval warning from %s: %s",
                provider_name,
                warning,
            )

    return external_records, source_summaries


def _scope_violation() -> HTTPException:
    """Build a document scope violation HTTP error."""
    return HTTPException(
        status_code=403,
        detail={
            "error_code": "document_scope_violation",
            "message": "Requested documents are outside the allowed knowledge scope.",
        },
    )


def _group_document_ids_by_kb(
    db: Session,
    document_ids: list[int],
) -> dict[int, list[int]]:
    """Group document IDs by owning KB while preserving requested order."""
    if not document_ids:
        return {}
    from app.models.knowledge import KnowledgeDocument

    rows = (
        db.query(KnowledgeDocument.id, KnowledgeDocument.kind_id)
        .filter(KnowledgeDocument.id.in_(document_ids))
        .all()
    )
    kb_by_doc_id = {doc_id: kb_id for doc_id, kb_id in rows}
    grouped: dict[int, list[int]] = {}
    for document_id in document_ids:
        kb_id = kb_by_doc_id.get(document_id)
        if kb_id is None:
            continue
        grouped.setdefault(kb_id, []).append(document_id)
    return grouped


def _validate_document_ids_against_scopes(
    db: Session,
    document_ids: list[int],
    scopes: list[KnowledgeBaseScopePayload],
) -> dict[int, list[int]]:
    """Validate document IDs against per-KB scopes and group them by KB."""
    grouped = _group_document_ids_by_kb(db, document_ids)
    scope_by_kb = {scope.knowledge_base_id: scope for scope in scopes}
    for document_id in document_ids:
        matched_kb_id = None
        for kb_id, ids in grouped.items():
            if document_id in ids:
                matched_kb_id = kb_id
                break
        if matched_kb_id is None:
            raise _scope_violation()
        scope = scope_by_kb.get(matched_kb_id)
        if scope is None:
            raise _scope_violation()
        if scope.scope_restricted and document_id not in scope.document_ids:
            raise _scope_violation()
    return grouped


async def _try_rank_specs(
    request: InternalRetrieveRequest,
    db: Session,
    specs: list,
    *,
    task_id: int | None,
) -> dict | None:
    """Attempt one unified rerank only for plain, authorized RAG requests."""
    from app.services.rag.ranking import try_rank
    from app.services.rag.remote_gateway import RemoteRagGateway
    from app.services.rag.rerank_policy import system_rerank_enabled

    if (
        request.external_knowledge_refs
        or request.restricted_mode
        or request.route_mode == "direct_injection"
        or not specs
        or any(getattr(spec, "route_mode", None) != "rag_retrieval" for spec in specs)
        or not system_rerank_enabled(db)
    ):
        return None
    subtask_id = (
        request.persistence_context.user_subtask_id
        if request.persistence_context is not None and task_id is not None
        else None
    )
    return await try_rank(
        RemoteRagGateway(),
        specs,
        actor=request.user_id,
        task_id=task_id,
        subtask_id=subtask_id,
    )


def _build_scoped_retrieval_specs(
    *,
    request: InternalRetrieveRequest,
    db: Session,
    scopes: list[KnowledgeBaseScopePayload],
    resolved_document_ids: list[int],
    runtime_context: DirectInjectionRuntimeContext | None,
    restricted_mode: bool,
    task_id: int | None,
) -> list:
    """Build per-scope retrieval runtime specs without executing them."""
    if resolved_document_ids:
        grouped_doc_ids = _validate_document_ids_against_scopes(
            db,
            resolved_document_ids,
            scopes,
        )
        retrieve_groups = [
            ([kb_id], doc_ids) for kb_id, doc_ids in grouped_doc_ids.items()
        ]
    else:
        unscoped_kb_ids = [
            scope.knowledge_base_id for scope in scopes if not scope.scope_restricted
        ]
        retrieve_groups: list[tuple[list[int], list[int] | None]] = []
        if unscoped_kb_ids:
            retrieve_groups.append((unscoped_kb_ids, None))
        for scope in scopes:
            if scope.scope_restricted and scope.document_ids:
                retrieve_groups.append(
                    ([scope.knowledge_base_id], list(scope.document_ids))
                )

    specs = []
    for kb_ids, group_document_ids in retrieve_groups:
        retrieval_scope = (
            RetrievalScope(document_ids=group_document_ids)
            if group_document_ids
            else None
        )
        runtime_spec = runtime_resolver.build_query_runtime_spec(
            knowledge_base_ids=kb_ids,
            query=request.query,
            search_hints=request.search_hints,
            max_results=request.max_results,
            scope=retrieval_scope,
            route_mode=request.route_mode,
            user_id=request.user_id,
            user_name=request.user_name,
            task_id=task_id,
            context_window=runtime_context.context_window if runtime_context else None,
            used_context_tokens=(
                runtime_context.used_context_tokens if runtime_context else 0
            ),
            reserved_output_tokens=(
                runtime_context.reserved_output_tokens if runtime_context else 4096
            ),
            context_buffer_ratio=(
                runtime_context.context_buffer_ratio if runtime_context else 0.1
            ),
            max_direct_chunks=(
                runtime_context.max_direct_chunks if runtime_context else 500
            ),
            restricted_mode=restricted_mode,
        )
        specs.append(_finalize_query_runtime_spec(runtime_spec, db, runtime_context))
    return specs


async def _execute_ordinary_specs(
    specs: list,
    *,
    request: InternalRetrieveRequest,
    db: Session,
    task_id: int | None,
) -> dict:
    """Execute the ordinary query path once for one or more specs."""
    all_records: list[dict] = []
    modes: set[str] = set()
    total_estimated_tokens = 0
    for runtime_spec in specs:
        result = await _execute_query(runtime_spec, db, task_id=task_id)
        modes.add(result.get("mode", "rag_retrieval"))
        total_estimated_tokens += result.get("total_estimated_tokens", 0)
        all_records.extend(result.get("records", []))
    all_records.sort(key=lambda record: record.get("score") or 0, reverse=True)
    all_records = all_records[: request.max_results]
    mode = "direct_injection" if modes == {"direct_injection"} else "rag_retrieval"
    return {
        "mode": mode,
        "records": all_records,
        "total": len(all_records),
        "total_estimated_tokens": total_estimated_tokens,
    }


async def _execute_scoped_retrieve(
    *,
    request: InternalRetrieveRequest,
    db: Session,
    scopes: list[KnowledgeBaseScopePayload],
    resolved_document_ids: list[int],
    runtime_context: DirectInjectionRuntimeContext | None,
    restricted_mode: bool,
    read_user_id: int,
    task_id: int | None,
) -> dict:
    """Execute retrieve grouped by per-KB scopes."""
    del read_user_id
    specs = _build_scoped_retrieval_specs(
        request=request,
        db=db,
        scopes=scopes,
        resolved_document_ids=resolved_document_ids,
        runtime_context=runtime_context,
        restricted_mode=restricted_mode,
        task_id=task_id,
    )
    if not specs:
        return {
            "mode": "rag_retrieval",
            "records": [],
            "total": 0,
            "total_estimated_tokens": 0,
            "message": "No documents are available in the current knowledge scope.",
        }

    ranked = await _try_rank_specs(request, db, specs, task_id=task_id)
    if ranked is not None:
        return ranked
    return await _execute_ordinary_specs(specs, request=request, db=db, task_id=task_id)


async def _retrieve_remotely(
    runtime_spec: QueryRuntimeSpec, db: Session, *, task_id: int | None = None
) -> dict:
    """Execute retrieval in knowledge_runtime by reference.

    The request carries the knowledge base IDs, not the resolved execution
    config: knowledge_runtime resolves the config for each knowledge base itself.
    """
    authorized = runtime_spec.authorized_resources or (
        runtime_resolver.build_query_authorized_resources(
            db=db,
            knowledge_base_ids=runtime_spec.knowledge_base_ids,
            read_user_id=runtime_spec.user_id,
            task_id=task_id,
        )
    )
    retrieval_spec = runtime_spec.model_copy(
        update={"route_mode": "rag_retrieval", "authorized_resources": authorized}
    )
    return await RemoteRagGateway().query(retrieval_spec, db=db)


async def _run_direct_injection(
    runtime_spec: QueryRuntimeSpec, db: Session, *, task_id: int | None = None
) -> dict:
    """Run Backend-side direct injection, else retrieve remotely.

    Direct injection only reads the original documents from MySQL. A rejected
    injection is executed by knowledge_runtime, never in the Backend process.
    """
    injection_result = await direct_injection.try_direct_injection_with_budget(
        knowledge_base_ids=runtime_spec.knowledge_base_ids,
        scope=runtime_spec.scope,
        db=db,
        route_mode=runtime_spec.route_mode,
        budget=runtime_spec.direct_injection_budget,
        metadata_condition=runtime_spec.metadata_condition,
    )
    if injection_result is not None:
        return injection_result
    return await _retrieve_remotely(runtime_spec, db, task_id=task_id)


def _resolve_read_identity(
    db: Session,
    request: InternalRetrieveRequest,
) -> tuple[int | None, int | None]:
    """Return the caller identity and the task scope it reads within.

    The task is derived from the user subtask the caller already reports, so
    task-bound knowledge bases keep their delegated read semantics.
    """
    from app.services.knowledge.knowledge_service import KnowledgeService

    persistence_context = request.persistence_context
    read_user_id = request.user_id
    task_id = KnowledgeService.resolve_task_id_for_user_subtask(
        db,
        persistence_context.user_subtask_id if persistence_context else None,
    )
    return read_user_id, task_id


def _finalize_query_runtime_spec(
    runtime_spec,
    db: Session,
    runtime_context: DirectInjectionRuntimeContext | None = None,
):
    if getattr(runtime_spec, "route_mode", "auto") != "auto":
        return runtime_spec
    required_attributes = (
        "query",
        "knowledge_base_ids",
        "scope",
        "direct_injection_budget",
        "model_copy",
    )
    if not all(hasattr(runtime_spec, attr) for attr in required_attributes):
        return runtime_spec

    budget = runtime_context or getattr(runtime_spec, "direct_injection_budget", None)
    resolved_route_mode = direct_injection.decide_route_mode_for_chat_shell(
        query=runtime_spec.query,
        knowledge_base_ids=runtime_spec.knowledge_base_ids,
        db=db,
        route_mode=runtime_spec.route_mode,
        scope=runtime_spec.scope,
        metadata_condition=runtime_spec.metadata_condition,
        context_window=budget.context_window if budget else None,
        used_context_tokens=budget.used_context_tokens if budget else 0,
        reserved_output_tokens=budget.reserved_output_tokens if budget else 4096,
        context_buffer_ratio=budget.context_buffer_ratio if budget else 0.1,
        max_direct_chunks=budget.max_direct_chunks if budget else 500,
    )
    return runtime_spec.model_copy(update={"route_mode": resolved_route_mode})


@trace_async(
    span_name="internal_rag.execute_query", tracer_name="app.api.endpoints.internal.rag"
)
async def _execute_query(
    runtime_spec: QueryRuntimeSpec, db: Session, *, task_id: int | None = None
) -> dict:
    """Resolve direct injection in the Backend, otherwise retrieve remotely."""
    if getattr(runtime_spec, "route_mode", None) == "direct_injection":
        return await _run_direct_injection(runtime_spec, db, task_id=task_id)

    return await _retrieve_remotely(runtime_spec, db, task_id=task_id)


@router.post(
    "/retrieve",
    response_model=(
        InternalRetrieveResponse
        | ProtectedKnowledgeMediationResponse
        | MixedRestrictedRetrieveResponse
    ),
)
async def internal_retrieve(
    request: InternalRetrieveRequest,
    db: Session = Depends(get_db),
):
    """Record a request fact without constructing a statistical result wrapper."""
    try:
        read_user_id, task_id = _resolve_read_identity(db, request)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    requested_ids = request.knowledge_base_ids or []
    knowledge_base_ids = (
        _scope_kb_ids(request.knowledge_base_scopes)
        if request.knowledge_base_scopes
        else requested_ids
    )
    if request.knowledge_base_id is not None:
        knowledge_base_ids = [request.knowledge_base_id]
    return await report_retrieval_request(
        entrypoint="chat",
        client_surface="chat_shell",
        requested_kb_ids=requested_ids or knowledge_base_ids,
        effective_kb_ids=knowledge_base_ids,
        route_mode=request.route_mode,
        restricted_mode=request.restricted_mode,
        actor_user_id=read_user_id,
        task_id=task_id,
        subtask_id=(
            request.persistence_context.user_subtask_id
            if request.persistence_context
            else None
        ),
        execute=lambda: _execute_internal_retrieve(
            request,
            db,
            read_user_id=read_user_id,
            task_id=task_id,
        ),
    )


async def _execute_internal_retrieve(
    request: InternalRetrieveRequest,
    db: Session,
    *,
    read_user_id: int | None,
    task_id: int | None,
):
    """
    Internal RAG retrieval endpoint for chat_shell.

    This endpoint provides simplified access to RAG retrieval without
    requiring complex parameters like retriever_ref and embedding_model_ref.
    The knowledge base configuration is read from the KB's spec.

    Args:
        request: Simplified retrieve request with knowledge_base_id
        db: Database session

    Returns:
        Retrieval results with records
    """
    try:
        scopes = request.knowledge_base_scopes or []
        knowledge_base_ids = request.knowledge_base_ids or []
        if scopes:
            knowledge_base_ids = _scope_kb_ids(scopes)
        if request.knowledge_base_id is not None:
            knowledge_base_ids = [request.knowledge_base_id]
            if scopes:
                scopes = [
                    scope
                    for scope in scopes
                    if scope.knowledge_base_id == request.knowledge_base_id
                ]
                if not scopes:
                    raise _scope_violation()

        resolved_document_ids = request.document_ids or []
        if not resolved_document_ids and request.document_names and knowledge_base_ids:
            resolved_document_ids = _resolve_document_names(
                db=db,
                knowledge_base_ids=knowledge_base_ids,
                document_names=request.document_names,
            )
            if not resolved_document_ids:
                response = InternalRetrieveResponse(
                    mode="rag_retrieval",
                    records=[],
                    total=0,
                    total_estimated_tokens=0,
                    message="Document names not found in the selected knowledge bases. Use kb_ls to inspect available documents first.",
                )
                return response

        if resolved_document_ids:
            logger.info(
                "[internal_rag] Filtering by %d documents: %s",
                len(resolved_document_ids),
                resolved_document_ids,
            )

        runtime_context = request.runtime_context
        persistence_context = request.persistence_context
        restricted_mode = request.restricted_mode

        retrieval_specs: list = []
        ranked_result = False
        if not knowledge_base_ids:
            result = {
                "mode": "rag_retrieval",
                "records": [],
                "total": 0,
                "total_estimated_tokens": 0,
            }
        elif scopes:
            retrieval_specs = _build_scoped_retrieval_specs(
                request=request,
                db=db,
                scopes=scopes,
                resolved_document_ids=resolved_document_ids,
                runtime_context=runtime_context,
                restricted_mode=restricted_mode,
                task_id=task_id,
            )
            if not retrieval_specs:
                result = {
                    "mode": "rag_retrieval",
                    "records": [],
                    "total": 0,
                    "total_estimated_tokens": 0,
                    "message": "No documents are available in the current knowledge scope.",
                }
            else:
                ranked = await _try_rank_specs(
                    request, db, retrieval_specs, task_id=task_id
                )
                if ranked is not None:
                    result = ranked
                    ranked_result = True
                else:
                    result = await _execute_ordinary_specs(
                        retrieval_specs,
                        request=request,
                        db=db,
                        task_id=task_id,
                    )
        else:
            runtime_spec = runtime_resolver.build_query_runtime_spec(
                knowledge_base_ids=knowledge_base_ids,
                query=request.query,
                search_hints=request.search_hints,
                max_results=request.max_results,
                scope=(
                    RetrievalScope(document_ids=resolved_document_ids)
                    if resolved_document_ids
                    else None
                ),
                route_mode=request.route_mode,
                user_id=request.user_id,
                user_name=request.user_name,
                task_id=task_id,
                context_window=(
                    runtime_context.context_window if runtime_context else None
                ),
                used_context_tokens=(
                    runtime_context.used_context_tokens if runtime_context else 0
                ),
                reserved_output_tokens=(
                    runtime_context.reserved_output_tokens if runtime_context else 4096
                ),
                context_buffer_ratio=(
                    runtime_context.context_buffer_ratio if runtime_context else 0.1
                ),
                max_direct_chunks=(
                    runtime_context.max_direct_chunks if runtime_context else 500
                ),
                restricted_mode=restricted_mode,
            )
            runtime_spec = _finalize_query_runtime_spec(
                runtime_spec,
                db,
                runtime_context,
            )
            retrieval_specs = [runtime_spec]
            ranked = await _try_rank_specs(request, db, [runtime_spec], task_id=task_id)
            if ranked is not None:
                result = ranked
                ranked_result = True
            else:
                result = await _execute_query(runtime_spec, db, task_id=task_id)

        records = list(result.get("records", []))
        response_records = list(records)
        external_records: list[RetrieveRecord] = []
        source_summaries: list[RetrievalSourceSummary] = []
        if request.external_knowledge_refs:
            external_records, source_summaries = await _retrieve_external_sources(
                request
            )

        # Calculate total content size for logging
        total_content_chars = sum(
            len(_retrieve_record_content(record)) for record in response_records
        ) + sum(len(record.content) for record in external_records)
        total_content_kb = total_content_chars / 1024
        available_for_kb = (
            direct_injection.calculate_ratio_based_direct_injection_budget(
                runtime_context.context_window if runtime_context else None
            )
        )
        available_injection_tokens = (
            direct_injection.calculate_available_injection_tokens(
                context_window=(
                    runtime_context.context_window if runtime_context else None
                ),
                used_context_tokens=(
                    runtime_context.used_context_tokens if runtime_context else 0
                ),
                reserved_output_tokens=(
                    runtime_context.reserved_output_tokens if runtime_context else 4096
                ),
                context_buffer_ratio=(
                    runtime_context.context_buffer_ratio if runtime_context else 0.1
                ),
            )
        )

        internal_mode = result.get("mode", "rag_retrieval")
        response_mode = "rag_retrieval" if external_records else internal_mode
        response_record_count = len(response_records) + len(external_records)

        logger.info(
            "[internal_rag] Retrieved %d records in mode=%s response_mode=%s "
            "for KBs %s, "
            "total_size=%.2fKB, estimated_tokens=%d, context_window=%s, "
            "used_context_tokens=%s, available_for_kb=%s, "
            "available_injection_tokens=%s, query_chars=%d%s",
            response_record_count,
            internal_mode,
            response_mode,
            knowledge_base_ids,
            total_content_kb,
            result.get("total_estimated_tokens", 0),
            runtime_context.context_window if runtime_context else None,
            runtime_context.used_context_tokens if runtime_context else None,
            available_for_kb,
            available_injection_tokens,
            len(request.query),
            (
                f", filtered by {len(resolved_document_ids)} docs"
                if resolved_document_ids
                else ""
            ),
        )

        total_estimated_tokens = result.get("total_estimated_tokens", 0)

        if persistence_context is not None:
            from app.services.rag.ranking import make_storage_guard
            from app.services.rag.rerank import RerankModelUnavailable

            document_scopes = (
                {
                    scope.knowledge_base_id: (
                        set(scope.document_ids) if scope.scope_restricted else None
                    )
                    for scope in scopes
                }
                if scopes
                else (
                    {kb_id: set(resolved_document_ids) for kb_id in knowledge_base_ids}
                    if resolved_document_ids
                    else {kb_id: None for kb_id in knowledge_base_ids}
                )
            )
            authorization_check = None
            if ranked_result and records:
                authorization_check = make_storage_guard(
                    records,
                    actor=request.user_id,
                    knowledge_base_ids=knowledge_base_ids,
                    document_scopes=document_scopes,
                    task_id=task_id,
                    subtask_id=(
                        persistence_context.user_subtask_id
                        if task_id is not None
                        else None
                    ),
                    expected_target=result.get("rerank_target"),
                )
            try:
                retrieval_persistence_service.persist_retrieval_result(
                    db=db,
                    user_subtask_id=persistence_context.user_subtask_id,
                    user_id=request.user_id,
                    query=request.query,
                    mode=internal_mode,
                    records=records,
                    restricted_mode=restricted_mode,
                    authorization_check=authorization_check,
                )
            except RerankModelUnavailable:
                if not ranked_result or not retrieval_specs:
                    raise
                fallback = await _execute_ordinary_specs(
                    retrieval_specs,
                    request=request,
                    db=db,
                    task_id=task_id,
                )
                result = fallback
                internal_mode = fallback.get("mode", "rag_retrieval")
                records = list(fallback.get("records", []))
                response_records = list(records)
                total_estimated_tokens = fallback.get("total_estimated_tokens", 0)
                ranked_result = False
                retrieval_persistence_service.persist_retrieval_result(
                    db=db,
                    user_subtask_id=persistence_context.user_subtask_id,
                    user_id=request.user_id,
                    query=request.query,
                    mode=internal_mode,
                    records=records,
                    restricted_mode=restricted_mode,
                )

        if restricted_mode and records:
            mediated_response = await protected_knowledge_mediator.transform(
                db=db,
                query=request.query,
                retrieval_mode=internal_mode,
                records=records,
                mediation_context=(
                    request.mediation_context.model_dump(exclude_none=True)
                    if request.mediation_context
                    else None
                ),
                knowledge_base_ids=knowledge_base_ids,
                total_estimated_tokens=total_estimated_tokens,
                user_id=request.user_id,
                user_name=request.user_name or "system",
            )
            if external_records or source_summaries:
                response = MixedRestrictedRetrieveResponse(
                    retrieval_mode=internal_mode,
                    restricted_safe_summary=_mediation_field(
                        mediated_response, "restricted_safe_summary"
                    ),
                    answer_contract=_mediation_field(
                        mediated_response, "answer_contract"
                    ),
                    message=_mediation_field(mediated_response, "message"),
                    total=(
                        int(_mediation_field(mediated_response, "total") or 0)
                        + len(external_records)
                    ),
                    total_estimated_tokens=total_estimated_tokens,
                    external_records=external_records,
                    source_summaries=source_summaries or None,
                )
                return response
            return mediated_response

        response = InternalRetrieveResponse(
            mode=response_mode,
            records=[
                *[_to_retrieve_record(record) for record in response_records],
                *external_records,
            ],
            total=len(response_records) + len(external_records),
            total_estimated_tokens=total_estimated_tokens,
            message=result.get("message"),
            source_summaries=source_summaries or None,
        )
        return response

    except RerankAccessDenied as e:
        logger.warning("[internal_rag] Rerank read access denied: %s", e)
        raise HTTPException(status_code=e.status_code, detail=e.detail) from e
    except ValueError as e:
        logger.warning("[internal_rag] Retrieval error: %s", e)
        raise HTTPException(status_code=400, detail=str(e))
    except HTTPException:
        raise
    except RemoteRagGatewayError as e:
        logger.warning("[internal_rag] Remote retrieval failed: %s", e)
        raise HTTPException(status_code=e.status_code or 502, detail=str(e)) from e
    except Exception as e:
        logger.error("[internal_rag] Retrieval failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


class KnowledgeBaseInfoRequest(BaseModel):
    """Request for getting knowledge base information."""

    knowledge_base_ids: list[int] = Field(..., description="List of knowledge base IDs")


class KnowledgeBaseInfo(BaseModel):
    """Complete information for a single knowledge base.

    Includes size information, configuration, and metadata needed by chat_shell
    for intelligent injection strategy and call limit enforcement.
    """

    id: int
    total_file_size: int  # Total file size in bytes
    document_count: int  # Number of active documents
    estimated_tokens: int  # Estimated token count (file_size / 4)
    max_calls_per_conversation: int  # Maximum tool calls allowed
    exempt_calls_before_check: int  # Calls exempt from token checking
    name: str  # Knowledge base name
    rag_enabled: bool  # Whether RAG retrieval is configured (has retriever)


class KnowledgeBaseInfoResponse(BaseModel):
    """Response for knowledge base info query."""

    items: list[KnowledgeBaseInfo]
    total_file_size: int  # Sum of all KB sizes
    total_estimated_tokens: int  # Sum of all estimated tokens


@router.post("/kb-size", response_model=KnowledgeBaseInfoResponse)
async def get_knowledge_base_info(
    request: KnowledgeBaseInfoRequest,
    db: Session = Depends(get_db),
):
    """
    Get complete information for knowledge bases.

    This endpoint returns size information, configuration, and metadata
    for the specified knowledge bases. Used by chat_shell for:
    1. Deciding whether to use direct injection or RAG retrieval
    2. Enforcing tool call limits per KB configuration
    3. Displaying KB names in logs and UI

    Args:
        request: Request with knowledge base IDs
        db: Database session

    Returns:
        Complete information for each knowledge base
    """
    from app.models.kind import Kind
    from app.services.knowledge import KnowledgeService

    items = []
    total_file_size = 0
    total_estimated_tokens = 0

    for kb_id in request.knowledge_base_ids:
        try:
            # Get file size, extracted text length, and document count in one query
            stats = KnowledgeService.get_active_document_text_length_stats(db, kb_id)
            file_size = stats.file_size_total
            doc_count = stats.active_document_count
            # Estimate tokens using extracted text length (better proxy than raw file size)
            # tested with real cases
            estimated_tokens = int(stats.text_length_total * 1.5)

            # Get KB configuration from Kind spec
            kb_kind = (
                db.query(Kind)
                .filter(Kind.id == kb_id, Kind.kind == "KnowledgeBase")
                .first()
            )

            if kb_kind:
                spec = kb_kind.json.get("spec", {})
                max_calls = spec.get("maxCallsPerConversation", 10)
                exempt_calls = spec.get("exemptCallsBeforeCheck", 5)
                kb_name = spec.get("name", f"KB-{kb_id}")

                # Check if RAG is enabled (has retriever configured)
                retrieval_config = spec.get("retrievalConfig")
                rag_enabled = bool(
                    retrieval_config and retrieval_config.get("retriever_name")
                )

                # Validate config
                if exempt_calls >= max_calls:
                    logger.warning(
                        "[internal_rag] Invalid KB config for KB %d: exempt=%d >= max=%d. Using defaults.",
                        kb_id,
                        exempt_calls,
                        max_calls,
                    )
                    max_calls, exempt_calls = 10, 5
            else:
                # KB not found, use defaults
                logger.warning(
                    "[internal_rag] KB %d not found, using default config", kb_id
                )
                max_calls, exempt_calls, kb_name, rag_enabled = (
                    10,
                    5,
                    f"KB-{kb_id}",
                    False,
                )

            items.append(
                KnowledgeBaseInfo(
                    id=kb_id,
                    total_file_size=file_size,
                    document_count=doc_count,
                    estimated_tokens=estimated_tokens,
                    max_calls_per_conversation=max_calls,
                    exempt_calls_before_check=exempt_calls,
                    name=kb_name,
                    rag_enabled=rag_enabled,
                )
            )

            total_file_size += file_size
            total_estimated_tokens += estimated_tokens

            logger.info(
                "[internal_rag] KB %d info: size=%d bytes, docs=%d, tokens=%d, limits=%d/%d, name=%s, rag_enabled=%s",
                kb_id,
                file_size,
                doc_count,
                estimated_tokens,
                max_calls,
                exempt_calls,
                kb_name,
                rag_enabled,
            )

        except Exception as e:
            logger.warning("[internal_rag] Failed to get info for KB %d: %s", kb_id, e)
            # Add default values for failed KBs
            items.append(
                KnowledgeBaseInfo(
                    id=kb_id,
                    total_file_size=0,
                    document_count=0,
                    estimated_tokens=0,
                    max_calls_per_conversation=10,  # Default
                    exempt_calls_before_check=5,  # Default
                    name=f"KB-{kb_id}",  # Default
                    rag_enabled=False,  # Default to False for failed KBs
                )
            )

    logger.info(
        "[internal_rag] Total KB info: %d bytes, ~%d tokens for %d KBs",
        total_file_size,
        total_estimated_tokens,
        len(request.knowledge_base_ids),
    )

    return KnowledgeBaseInfoResponse(
        items=items,
        total_file_size=total_file_size,
        total_estimated_tokens=total_estimated_tokens,
    )


# ============== Document Listing API (kb_ls) ==============


class ListDocsRequest(BaseModel):
    """Request for listing documents in a knowledge base."""

    knowledge_base_id: int = Field(..., description="Knowledge base ID")
    offset: int = Field(default=0, ge=0, description="Start offset for pagination")
    limit: int = Field(
        default=20,
        ge=1,
        le=100,
        description="Maximum number of documents to return",
    )
    knowledge_base_scopes: Optional[list[KnowledgeBaseScopePayload]] = Field(
        default=None,
        description="Optional per-KB access scopes for scoped Responses requests.",
    )


class DocItem(BaseModel):
    """Document item with metadata and summary."""

    id: int = Field(..., description="Document ID")
    name: str = Field(..., description="Document name")
    file_extension: str = Field(..., description="File type (pdf, md, txt, etc.)")
    file_size: int = Field(..., description="File size in bytes")
    short_summary: Optional[str] = Field(
        None, description="Short summary (50-100 chars)"
    )
    is_active: bool = Field(..., description="Whether document is indexed")
    created_at: datetime = Field(..., description="Creation timestamp")


class ListDocsResponse(BaseModel):
    """Response for document listing."""

    documents: list[DocItem]
    total: int
    returned_count: int
    offset: int
    limit: int
    has_more: bool


@router.post("/list-docs", response_model=ListDocsResponse)
async def list_documents(
    request: ListDocsRequest,
    db: Session = Depends(get_db),
) -> ListDocsResponse:
    """
    List documents in a knowledge base with metadata and summaries.

    Similar to 'ls -l' command. Returns document names, sizes, types,
    and short summaries for AI to explore available content.

    Args:
        request: Request with knowledge base ID
        db: Database session

    Returns:
        List of documents with metadata
    """
    try:
        from app.models.knowledge import KnowledgeDocument

        # Query documents directly (internal API, permission checked at task level)
        base_query = db.query(KnowledgeDocument).filter(
            KnowledgeDocument.kind_id == request.knowledge_base_id
        )
        restricted_scope = None
        if (
            request.knowledge_base_scopes
            and request.knowledge_base_id
            not in _scope_kb_ids(request.knowledge_base_scopes)
        ):
            raise _scope_violation()
        for scope in request.knowledge_base_scopes or []:
            if (
                scope.knowledge_base_id == request.knowledge_base_id
                and scope.scope_restricted
            ):
                restricted_scope = scope
                break
        if restricted_scope is not None:
            if not restricted_scope.document_ids:
                return ListDocsResponse(
                    documents=[],
                    total=0,
                    returned_count=0,
                    offset=request.offset,
                    limit=request.limit,
                    has_more=False,
                )
            base_query = base_query.filter(
                KnowledgeDocument.id.in_(restricted_scope.document_ids)
            )
        total = base_query.count()
        documents = (
            base_query.order_by(KnowledgeDocument.created_at.desc())
            .offset(request.offset)
            .limit(request.limit)
            .all()
        )

        doc_items = []
        for doc in documents:
            # Extract short_summary from summary JSON field
            short_summary = None
            if doc.summary and isinstance(doc.summary, dict):
                short_summary = doc.summary.get("short_summary")

            doc_items.append(
                DocItem(
                    id=doc.id,
                    name=doc.name,
                    file_extension=doc.file_extension or "",
                    file_size=doc.file_size or 0,
                    short_summary=short_summary,
                    is_active=doc.is_active,
                    created_at=doc.created_at,
                )
            )

        logger.info(
            "[internal_rag] Listed %d documents for KB %d (offset=%d limit=%d total=%d)",
            len(doc_items),
            request.knowledge_base_id,
            request.offset,
            request.limit,
            total,
        )

        return ListDocsResponse(
            documents=doc_items,
            total=total,
            returned_count=len(doc_items),
            offset=request.offset,
            limit=request.limit,
            has_more=request.offset + len(doc_items) < total,
        )

    except HTTPException:
        raise
    except Exception as e:
        logger.error(
            "[internal_rag] List documents failed for KB %d: %s",
            request.knowledge_base_id,
            e,
            exc_info=True,
        )
        raise HTTPException(status_code=500, detail=str(e)) from e


# ============== Document Reading API (kb_head) ==============


class ReadDocRequest(BaseModel):
    """Request for reading document content."""

    document_id: int = Field(..., description="Document ID")
    offset: int = Field(default=0, ge=0, description="Start position in characters")
    limit: int = Field(
        default=DEFAULT_READ_DOC_LIMIT,
        ge=1,
        le=MAX_READ_DOC_LIMIT,
        description="Max characters to return",
    )
    knowledge_base_ids: Optional[list[int]] = Field(
        default=None,
        description="Optional list of allowed KB IDs for security validation",
    )
    knowledge_base_scopes: Optional[list[KnowledgeBaseScopePayload]] = Field(
        default=None,
        description="Optional per-KB access scopes for scoped Responses requests.",
    )


class ReadDocsRequest(BaseModel):
    """Batch request for reading document content."""

    user_id: int = Field(..., gt=0, strict=True, description="Document reader identity")
    document_ids: list[int] = Field(..., description="Document IDs")
    offset: int = Field(default=0, ge=0, description="Start position in characters")
    limit: int = Field(
        default=DEFAULT_READ_DOC_LIMIT,
        ge=1,
        le=MAX_READ_DOC_LIMIT,
        description="Max characters to return per document",
    )
    knowledge_base_ids: Optional[list[int]] = Field(
        default=None,
        description="Optional list of allowed KB IDs for security validation",
    )
    knowledge_base_scopes: Optional[list[KnowledgeBaseScopePayload]] = Field(
        default=None,
        description="Optional per-KB access scopes for scoped Responses requests.",
    )
    persistence_context: Optional[RetrievePersistenceContext] = Field(
        default=None,
        description="Optional kb_head persistence metadata handled in Backend",
    )


class ReadDocResponse(BaseModel):
    """Response for document reading."""

    document_id: int = Field(..., description="Document ID")
    name: str = Field(..., description="Document name")
    content: str = Field(..., description="Document content (partial)")
    total_length: int = Field(..., description="Total document length in characters")
    offset: int = Field(..., description="Actual start position")
    returned_length: int = Field(..., description="Number of characters returned")
    has_more: bool = Field(..., description="Whether more content is available")
    kb_id: Optional[int] = Field(
        default=None, description="Knowledge base ID this document belongs to"
    )


class ReadDocItemResponse(BaseModel):
    """Single item in batch document reading response."""

    id: int = Field(..., description="Document ID")
    name: Optional[str] = Field(default=None, description="Document name")
    content: Optional[str] = Field(
        default=None, description="Document content (partial)"
    )
    total_length: int = Field(default=0, description="Total document length")
    offset: int = Field(default=0, description="Actual start position")
    returned_length: int = Field(default=0, description="Returned content length")
    has_more: bool = Field(default=False, description="Whether more content exists")
    kb_id: Optional[int] = Field(
        default=None, description="Knowledge base ID this document belongs to"
    )
    error: Optional[str] = Field(default=None, description="Per-document error")


class ReadDocsResponse(BaseModel):
    """Response for batch document reading."""

    documents: list[ReadDocItemResponse]
    total: int


@router.post("/read-doc", response_model=ReadDocResponse)
async def read_document(
    request: ReadDocRequest,
    db: Session = Depends(get_db),
) -> ReadDocResponse:
    """
    Read document content with offset/limit pagination.

    Similar to 'head -c' command. Returns partial content starting from
    offset position. Use has_more flag to check if more content exists.

    Args:
        request: Request with document ID, offset, and limit
        db: Database session

    Returns:
        Document content with pagination info
    """
    try:
        from app.services.knowledge.document_read_service import (
            DOCUMENT_READ_ERROR_ACCESS_DENIED,
            DOCUMENT_READ_ERROR_NOT_FOUND,
            document_read_service,
        )

        if request.knowledge_base_scopes:
            _validate_document_ids_against_scopes(
                db,
                [request.document_id],
                request.knowledge_base_scopes,
            )
        results = document_read_service.read_documents(
            db=db,
            document_ids=[request.document_id],
            offset=request.offset,
            limit=request.limit,
            knowledge_base_ids=request.knowledge_base_ids,
            entrypoint="kb_head",
        )
        result = results[0] if results else None

        if not result or result.get("error_code") == DOCUMENT_READ_ERROR_NOT_FOUND:
            raise HTTPException(status_code=404, detail="Document not found")
        if result.get("error_code") == DOCUMENT_READ_ERROR_ACCESS_DENIED:
            raise HTTPException(
                status_code=403,
                detail="Access denied: document not in allowed knowledge bases",
            )

        logger.info(
            "[internal_rag] Read document %d: offset=%d, returned=%d/%d, has_more=%s",
            request.document_id,
            result.get("offset", 0),
            result.get("returned_length", 0),
            result.get("total_length", 0),
            result.get("has_more", False),
        )

        return ReadDocResponse(
            document_id=result["id"],
            name=result.get("name", ""),
            content=result.get("content", ""),
            total_length=result.get("total_length", 0),
            offset=result.get("offset", 0),
            returned_length=result.get("returned_length", 0),
            has_more=result.get("has_more", False),
            kb_id=result.get("kb_id"),
        )

    except HTTPException:
        raise
    except Exception as e:
        logger.error(
            "[internal_rag] Read document failed for doc %d: %s",
            request.document_id,
            e,
            exc_info=True,
        )
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/read-docs", response_model=ReadDocsResponse)
async def read_documents(
    request: ReadDocsRequest,
    db: Session = Depends(get_db),
) -> ReadDocsResponse:
    """Read multiple documents and optionally persist kb_head usage."""
    try:
        from app.services.knowledge.document_read_service import document_read_service

        persistence_context = request.persistence_context
        if request.knowledge_base_scopes:
            _validate_document_ids_against_scopes(
                db,
                request.document_ids,
                request.knowledge_base_scopes,
            )
        results = document_read_service.read_documents(
            db=db,
            document_ids=request.document_ids,
            offset=request.offset,
            limit=request.limit,
            knowledge_base_ids=request.knowledge_base_ids,
            user_subtask_id=(
                persistence_context.user_subtask_id if persistence_context else None
            ),
            user_id=request.user_id,
            entrypoint="kb_head",
        )

        logger.info(
            "[internal_rag] Read %d documents in batch: requested=%d, subtask_id=%s",
            len(results),
            len(request.document_ids),
            persistence_context.user_subtask_id if persistence_context else None,
        )

        return ReadDocsResponse(
            documents=[
                ReadDocItemResponse(
                    id=result["id"],
                    name=result.get("name"),
                    content=result.get("content"),
                    total_length=result.get("total_length", 0),
                    offset=result.get("offset", 0),
                    returned_length=result.get("returned_length", 0),
                    has_more=result.get("has_more", False),
                    kb_id=result.get("kb_id"),
                    error=result.get("error"),
                )
                for result in results
            ],
            total=len(results),
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error("[internal_rag] Read documents failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail=str(e)) from e
