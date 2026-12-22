# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Validate retrieval identity, actual resources and per-library read rights."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Mapping, Sequence

from sqlalchemy import tuple_
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import DocumentStatus, KnowledgeDocument
from app.models.user import User
from app.services.adapters.public_model import is_public_model_allowed_for_user
from app.services.knowledge.knowledge_access_policy import (
    get_knowledge_base_tool_access_mode_by_ids,
)
from app.services.rag.rerank import RerankAccessDenied, RerankModelUnavailable
from app.services.rag.rerank_policy import (
    EffectiveRerankTarget,
    effective_rerank_target,
)
from shared.db.capability_reference import resolve_model_kind, resolve_retriever_kind
from shared.knowledge_module import EMBEDDING_RESOURCE_CATEGORY
from shared.knowledge_module.ranking import validate_candidate_provenance
from shared.models import (
    RemoteAuthorizedRetrievalResources,
    RemoteRetrievalResourceRef,
)
from shared.models.knowledge import KnowledgeBaseToolAccessMode
from shared.utils.model_category import resolve_model_category

if TYPE_CHECKING:
    from app.services.rag.runtime_specs import QueryRuntimeSpec


def _owner_embedding_kind(db: Session, owner_id: int, entry: Any) -> Kind | None:
    """Resolve the exact embedding Kind the runtime loads for the owner."""
    kind = resolve_model_kind(
        db,
        name=entry.embedding_model.name,
        namespace=entry.embedding_model.namespace,
        user_id=owner_id,
    )
    if kind is None or not kind.is_active:
        return None
    if (
        resolve_model_category((kind.json or {}).get("spec"))
        != EMBEDDING_RESOURCE_CATEGORY
    ):
        return None
    return kind


def _owner_resources_valid(
    db: Session,
    entry: Any,
    cache: dict[tuple[Any, ...], bool],
) -> bool:
    owner_id = entry.index_owner_user_id
    retriever_key = ("r", owner_id, entry.retriever.namespace, entry.retriever.name)
    if retriever_key not in cache:
        retriever = resolve_retriever_kind(
            db,
            name=entry.retriever.name,
            namespace=entry.retriever.namespace,
            user_id=owner_id,
        )
        cache[retriever_key] = retriever is not None and retriever.is_active
    if not cache[retriever_key]:
        return False
    embedding_key = (
        "e",
        owner_id,
        entry.embedding_model.namespace,
        entry.embedding_model.name,
    )
    if embedding_key not in cache:
        cache[embedding_key] = _owner_embedding_kind(db, owner_id, entry) is not None
    return cache[embedding_key]


def _actor_can_use_actual_embedding(
    db: Session,
    user: User,
    owner_id: int,
    entry: Any,
    cache: dict[tuple[Any, ...], bool],
) -> bool:
    """Check the actor may use the actual embedding resource, not a namesake."""
    key = (
        "ae",
        user.id,
        owner_id,
        entry.embedding_model.namespace,
        entry.embedding_model.name,
    )
    if key in cache:
        return cache[key]
    actual = _owner_embedding_kind(db, owner_id, entry)
    if actual is None:
        cache[key] = False
        return False
    actor_kind = resolve_model_kind(
        db,
        name=entry.embedding_model.name,
        namespace=entry.embedding_model.namespace,
        user_id=user.id,
    )
    allowed = actor_kind is not None and actor_kind.id == actual.id
    if allowed and actual.user_id == 0:
        allowed = is_public_model_allowed_for_user(actual.json, user.user_name)
    cache[key] = allowed
    return allowed


def _load_knowledge_bases(
    db: Session, knowledge_base_ids: list[int]
) -> dict[int, Kind]:
    rows = (
        db.query(Kind)
        .populate_existing()
        .filter(
            Kind.id.in_(knowledge_base_ids),
            Kind.kind == "KnowledgeBase",
            Kind.is_active.is_(True),
        )
        .all()
    )
    return {row.id: row for row in rows}


def _direct_access_ids(
    db: Session, user_id: int, knowledge_bases: Mapping[int, Kind]
) -> set[int]:
    from app.services.knowledge.knowledge_visibility_query import (
        get_directly_accessible_knowledge_base_ids,
    )

    return get_directly_accessible_knowledge_base_ids(
        db, user_id=user_id, candidate_ids=list(knowledge_bases)
    )


def _verify_read_access(
    db: Session,
    *,
    user: User,
    knowledge_base_ids: Sequence[int],
    task_id: int | None,
) -> dict[int, Kind]:
    from app.services.chat.task_default_knowledge_bases import (
        resolve_task_default_knowledge_base_read_user_id,
    )
    from app.services.knowledge.knowledge_service import KnowledgeService

    knowledge_bases = _load_knowledge_bases(db, list(knowledge_base_ids))
    if set(knowledge_bases) != set(knowledge_base_ids):
        raise RerankAccessDenied("Access denied to knowledge base")
    direct_ids = _direct_access_ids(db, user.id, knowledge_bases)
    if task_id is None:
        if direct_ids != set(knowledge_base_ids):
            denied = next(
                kb_id for kb_id in knowledge_base_ids if kb_id not in direct_ids
            )
            raise RerankAccessDenied(f"Access denied to knowledge base {denied}")
        return knowledge_bases
    for kb_id in knowledge_base_ids:
        if kb_id in direct_ids:
            continue
        access_user_id = resolve_task_default_knowledge_base_read_user_id(
            db, task_id, user.id, kb_id
        )
        if access_user_id is None or access_user_id == user.id:
            raise RerankAccessDenied(f"Access denied to knowledge base {kb_id}")
        reader = (
            db.query(User)
            .filter(User.id == access_user_id, User.is_active.is_(True))
            .first()
        )
        if reader is None:
            raise RerankAccessDenied(f"Access denied to knowledge base {kb_id}")
        _kb, has_access = KnowledgeService.get_knowledge_base(db, kb_id, reader.id)
        if not has_access:
            raise RerankAccessDenied(f"Access denied to knowledge base {kb_id}")
    return knowledge_bases


def _verify_scope_documents(
    db: Session,
    specs: Sequence["QueryRuntimeSpec"],
) -> None:
    requirements: list[tuple[set[int], set[int]]] = []
    document_ids: set[int] = set()
    for spec in specs:
        if spec.scope is None or spec.scope.document_ids is None:
            continue
        for document_id in spec.scope.document_ids:
            if type(document_id) is not int or document_id <= 0:
                raise RerankAccessDenied(
                    "Access denied to knowledge base document scope"
                )
        required = set(spec.scope.document_ids)
        requirements.append((required, set(spec.knowledge_base_ids)))
        document_ids.update(required)
    if not requirements:
        return
    rows = (
        db.query(KnowledgeDocument.id, KnowledgeDocument.kind_id)
        .filter(
            KnowledgeDocument.id.in_(document_ids),
            KnowledgeDocument.status == DocumentStatus.ENABLED,
            KnowledgeDocument.is_active.is_(True),
            KnowledgeDocument.source_type != "link",
        )
        .all()
    )
    kb_by_document_id = {int(document_id): int(kb_id) for document_id, kb_id in rows}
    for required, allowed_kb_ids in requirements:
        if any(
            kb_by_document_id.get(document_id) not in allowed_kb_ids
            for document_id in required
        ):
            raise RerankAccessDenied("Access denied to knowledge base document scope")


def _fresh_authorized_entry(
    db: Session,
    kb: Kind,
    *,
    actor: User,
    cache: dict[tuple[Any, ...], bool],
) -> RemoteAuthorizedRetrievalResources:
    """Resolve the current stored references and validate actual resources."""
    retrieval_config = ((kb.json or {}).get("spec") or {}).get("retrievalConfig")
    if not isinstance(retrieval_config, Mapping):
        raise RerankAccessDenied("Knowledge base retrieval configuration is missing")
    retriever_name = retrieval_config.get("retriever_name")
    embedding_config = retrieval_config.get("embedding_config") or {}
    embedding_name = (
        embedding_config.get("model_name")
        if isinstance(embedding_config, Mapping)
        else None
    )
    if not isinstance(retriever_name, str) or not retriever_name.strip():
        raise RerankAccessDenied("Knowledge base retriever configuration is missing")
    if not isinstance(embedding_name, str) or not embedding_name.strip():
        raise RerankAccessDenied("Knowledge base embedding configuration is missing")
    retriever_ns = retrieval_config.get("retriever_namespace") or "default"
    embedding_ns = (
        embedding_config.get("model_namespace") or "default"
        if isinstance(embedding_config, Mapping)
        else "default"
    )
    entry = RemoteAuthorizedRetrievalResources(
        knowledge_base_id=kb.id,
        index_owner_user_id=kb.user_id,
        operation="query",
        retriever=RemoteRetrievalResourceRef(
            kind="Retriever", name=retriever_name, namespace=retriever_ns
        ),
        embedding_model=RemoteRetrievalResourceRef(
            kind="Model", name=embedding_name, namespace=embedding_ns
        ),
    )
    if not _owner_resources_valid(db, entry, cache):
        raise RerankAccessDenied(
            f"Retrieval resources are not available to knowledge base {kb.id} owner"
        )
    if not _actor_can_use_actual_embedding(
        db, actor, entry.index_owner_user_id, entry, cache
    ):
        raise RerankAccessDenied(
            f"Embedding model is not available to the current reader for knowledge base {kb.id}"
        )
    return entry


def _verify_cached_spec_resources(
    specs: Sequence["QueryRuntimeSpec"],
    fresh_by_kb: Mapping[int, RemoteAuthorizedRetrievalResources],
) -> None:
    for spec in specs:
        if not spec.authorized_resources:
            continue
        by_kb = {
            entry.knowledge_base_id: entry
            for entry in spec.authorized_resources
            if entry.operation == "query"
        }
        if set(by_kb) != set(spec.knowledge_base_ids):
            raise RerankAccessDenied("Prepared retrieval authorization is invalid")
        for kb_id in spec.knowledge_base_ids:
            cached = by_kb[kb_id]
            fresh = fresh_by_kb[kb_id]
            if (
                cached.index_owner_user_id != fresh.index_owner_user_id
                or cached.retriever != fresh.retriever
                or cached.embedding_model != fresh.embedding_model
            ):
                raise RerankAccessDenied(
                    "Prepared retrieval resources changed; authorization must be rebuilt"
                )


def verify_rerank_read_access(
    db: Session,
    *,
    user_id: int,
    specs: Sequence["QueryRuntimeSpec"],
    task_id: int | None = None,
    refresh_specs: bool = True,
) -> None:
    """Validate read rights, scopes and actual resources; deny on any failure."""
    kb_ids = list(
        dict.fromkeys(kb_id for spec in specs for kb_id in spec.knowledge_base_ids)
    )
    if not kb_ids:
        raise RerankAccessDenied("Access denied to knowledge base")
    user = db.get(User, user_id, populate_existing=True)
    if user is None or not user.is_active:
        raise RerankAccessDenied("Access denied to current user")
    knowledge_bases = _verify_read_access(
        db, user=user, knowledge_base_ids=kb_ids, task_id=task_id
    )
    mode, _reason = get_knowledge_base_tool_access_mode_by_ids(db, user_id, kb_ids)
    if mode != KnowledgeBaseToolAccessMode.FULL:
        raise RerankAccessDenied("Knowledge base tool access does not allow reranking")
    _verify_scope_documents(db, specs)
    cache: dict[tuple[Any, ...], bool] = {}
    fresh_by_kb = {
        kb_id: _fresh_authorized_entry(
            db, knowledge_bases[kb_id], actor=user, cache=cache
        )
        for kb_id in kb_ids
    }
    _verify_cached_spec_resources(specs, fresh_by_kb)
    if refresh_specs:
        for spec in specs:
            spec.authorized_resources = [
                fresh_by_kb[kb_id] for kb_id in spec.knowledge_base_ids
            ]


def validate_candidate_documents(
    db: Session,
    records: Sequence[Mapping[str, Any]],
    document_scopes: Mapping[int, set[int] | None],
) -> bool:
    """Verify every candidate document still belongs to its scoped, active KB."""
    keys: set[tuple[int, int]] = set()
    for record in records:
        kb_id = record.get("knowledge_base_id")
        document_id = record.get("document_id")
        if type(kb_id) is not int or kb_id not in document_scopes:
            return False
        if type(document_id) is not int or document_id <= 0:
            return False
        allowed = document_scopes[kb_id]
        if not validate_candidate_provenance(record, str(kb_id), document_id, allowed):
            return False
        keys.add((kb_id, document_id))
    if not keys:
        return True
    rows = (
        db.query(
            KnowledgeDocument.kind_id,
            KnowledgeDocument.id,
            KnowledgeDocument.name,
        )
        .filter(
            tuple_(KnowledgeDocument.kind_id, KnowledgeDocument.id).in_(keys),
            KnowledgeDocument.status == DocumentStatus.ENABLED,
            KnowledgeDocument.is_active.is_(True),
            KnowledgeDocument.source_type != "link",
        )
        .all()
    )
    titles = {(kb_id, doc_id): name for kb_id, doc_id, name in rows}
    if titles.keys() != keys:
        return False
    for record in records:
        if not isinstance(record, dict):
            return False
        record["title"] = titles[
            (int(record["knowledge_base_id"]), int(record["document_id"]))
        ]
    return True


def verify_rerank_storage_access(
    db: Session,
    *,
    user_id: int,
    knowledge_base_ids: Sequence[int],
    task_id: int | None,
    subtask_id: int | None = None,
    expected_target: Mapping[str, Any] | None = None,
    records: Sequence[Mapping[str, Any]],
    document_scopes: Mapping[int, set[int] | None],
) -> None:
    """Recheck read, document and model eligibility before history storage."""
    kb_ids = list(dict.fromkeys(knowledge_base_ids))
    if not kb_ids:
        raise RerankAccessDenied("Access denied to knowledge base")
    user = db.get(User, user_id, populate_existing=True)
    if user is None or not user.is_active:
        raise RerankAccessDenied("Access denied to current user")
    knowledge_bases = _verify_read_access(
        db, user=user, knowledge_base_ids=kb_ids, task_id=task_id
    )
    mode, _reason = get_knowledge_base_tool_access_mode_by_ids(db, user_id, kb_ids)
    if mode != KnowledgeBaseToolAccessMode.FULL:
        raise RerankAccessDenied("Knowledge base tool access does not allow reranking")
    cache: dict[tuple[Any, ...], bool] = {}
    for kb_id in kb_ids:
        _fresh_authorized_entry(db, knowledge_bases[kb_id], actor=user, cache=cache)
    if not validate_candidate_documents(db, records, document_scopes):
        raise RerankAccessDenied("Access denied to knowledge base documents")
    target = effective_rerank_target(
        db,
        user_id=user_id,
        task_id=task_id,
        subtask_id=subtask_id,
    )
    if target is None:
        raise RerankModelUnavailable("Rerank model eligibility changed")
    if expected_target is not None and (
        target.model_id != expected_target.get("model_id")
        or target.fingerprint != expected_target.get("fingerprint")
        or target.endpoint.url != expected_target.get("url")
        or target.team_id != expected_target.get("team_id")
    ):
        raise RerankModelUnavailable("Rerank model changed before storage")
