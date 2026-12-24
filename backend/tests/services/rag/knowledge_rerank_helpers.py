# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0


from __future__ import annotations

import asyncio
import contextlib
import json
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
from app.models.knowledge import DocumentStatus, KnowledgeDocument
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.models.user import User
from app.schemas.knowledge_rerank import (
    KnowledgeRerankPolicyUpdate,
    RerankModelRefInput,
)
from app.services.rag import ranking, rerank, rerank_access, rerank_policy
from app.services.rag.remote_gateway import (
    CandidateOverflow,
    CandidateUnsupported,
    RemoteRagGatewayError,
)
from app.services.rag.runtime_specs import QueryRuntimeSpec
from shared.knowledge_module.operations import QueryTarget, query_candidates
from shared.models import (
    CANDIDATE_PROTOCOL_VERSION,
    RemoteAuthorizedRetrievalResources,
    RemoteCandidateGroup,
    RemoteCandidateRecord,
    RemoteCandidateResponse,
    RemoteRetrievalResourceRef,
    RetrievalScope,
)
from tests.utils.retrieval_resources import embedding_model_kind, retriever_kind


def _session_factory(db: Session):
    @contextlib.contextmanager
    def factory():
        yield db

    return factory


def _model_kind(
    db: Session,
    name: str = "rerank-a",
    *,
    namespace: str = "default",
    base_url: str = "http://rerank.local/v1",
    model_id: str = "rerank-v1",
    top_n: int = 100,
) -> Kind:
    kind = Kind(
        user_id=0,
        kind="Model",
        name=name,
        namespace=namespace,
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Model",
            "metadata": {
                "name": name,
                "namespace": namespace,
                "displayName": f"Rerank {name}",
            },
            "spec": {
                "modelType": "rerank",
                "protocol": "custom",
                "modelConfig": {
                    "env": {
                        "model": "custom",
                        "model_id": model_id,
                        "base_url": base_url,
                        "api_key": "EMPTY",
                    }
                },
                "rerankConfig": {"top_n": top_n, "return_documents": False},
            },
        },
        is_active=True,
    )
    db.add(kind)
    db.commit()
    db.refresh(kind)
    return kind


def _setup_kb(
    db: Session,
    owner: User,
    *,
    name: str = "kb-a",
    doc_names: tuple[str, ...] = ("doc-a",),
) -> tuple[Kind, list[KnowledgeDocument]]:
    if (
        db.query(Kind)
        .filter(Kind.kind == "Retriever", Kind.name == "retriever-a")
        .first()
        is None
    ):
        db.add(retriever_kind(0, "retriever-a"))
    if (
        db.query(Kind).filter(Kind.kind == "Model", Kind.name == "embed-a").first()
        is None
    ):
        db.add(embedding_model_kind(0, "embed-a"))
    kb = Kind(
        user_id=owner.id,
        kind="KnowledgeBase",
        name=name,
        namespace="default",
        json={
            "metadata": {"name": name, "namespace": "default"},
            "spec": {
                "name": name,
                "retrievalConfig": {
                    "retriever_name": "retriever-a",
                    "retriever_namespace": "default",
                    "embedding_config": {
                        "model_name": "embed-a",
                        "model_namespace": "default",
                    },
                    "top_k": 20,
                    "score_threshold": 0.7,
                    "retrieval_mode": "vector",
                },
            },
        },
        is_active=True,
    )
    db.add(kb)
    db.commit()
    db.refresh(kb)
    docs = []
    for index, doc_name in enumerate(doc_names):
        document = KnowledgeDocument(
            kind_id=kb.id,
            attachment_id=index + 1,
            name=doc_name,
            file_extension="md",
            file_size=10,
            status=DocumentStatus.ENABLED,
            user_id=owner.id,
            is_active=True,
            index_status="success",
            source_type="file",
        )
        db.add(document)
        docs.append(document)
    db.commit()
    for document in docs:
        db.refresh(document)
    return kb, docs


def _enable_policy(
    db: Session,
    model: Kind,
    *,
    approved: list[Kind] | None = None,
    default: Kind | None = None,
) -> None:
    approved_models = approved or [model]
    refs = [
        RerankModelRefInput(id=item.id, name=item.name, namespace=item.namespace)
        for item in approved_models
    ]
    target = default or model
    rerank_policy.save_system_policy(
        db,
        KnowledgeRerankPolicyUpdate(
            enabled=True,
            default_model=RerankModelRefInput(
                id=target.id, name=target.name, namespace=target.namespace
            ),
            approved_models=refs,
        ),
        updated_by=1,
    )


def _spec(
    kb: Kind,
    owner_id: int,
    *,
    max_results: int = 2,
    query: str = "release checklist",
    document_ids: list[int] | None = None,
    deduplicate: bool = False,
) -> QueryRuntimeSpec:
    return QueryRuntimeSpec(
        knowledge_base_ids=[kb.id],
        query=query,
        max_results=max_results,
        deduplicate_by_document=deduplicate,
        route_mode="rag_retrieval",
        user_id=owner_id,
        scope=(
            RetrievalScope(document_ids=document_ids)
            if document_ids is not None
            else None
        ),
        authorized_resources=[
            RemoteAuthorizedRetrievalResources(
                operation="query",
                knowledge_base_id=kb.id,
                index_owner_user_id=kb.user_id,
                retriever=RemoteRetrievalResourceRef(
                    kind="Retriever", name="retriever-a", namespace="default"
                ),
                embedding_model=RemoteRetrievalResourceRef(
                    kind="Model", name="embed-a", namespace="default"
                ),
            )
        ],
    )


def _record(
    kb_id: int,
    doc_id: int,
    content: str,
    *,
    score: float = 0.9,
    chunk: int = 1,
) -> dict[str, Any]:
    return {
        "content": content,
        "title": f"doc-{doc_id}",
        "score": score,
        "knowledge_base_id": kb_id,
        "document_id": doc_id,
        "metadata": {
            "knowledge_id": str(kb_id),
            "doc_ref": f"doc_{doc_id}",
            "chunk_id": chunk,
        },
    }


class FakeGateway:
    def __init__(self, candidates: dict[int, list[dict[str, Any]]]):
        self.candidates = candidates
        self.calls: list[tuple[QueryRuntimeSpec, dict[str, int]]] = []
        self.query_calls: list[Any] = []
        self.on_cancel: Any = None

    async def query_candidates(
        self,
        spec: QueryRuntimeSpec,
        *,
        windows: dict[str, int],
        deadline: float,
        byte_budget: Any,
    ) -> RemoteCandidateResponse:
        self.calls.append((spec, windows))
        if self.on_cancel is not None:
            self.on_cancel()
        groups = []
        records = []
        for kb_id in spec.knowledge_base_ids:
            local = self.candidates.get(kb_id, [])[: windows[str(kb_id)]]
            groups.append(
                RemoteCandidateGroup(
                    knowledge_base_id=kb_id, count=len(local), total=len(local)
                )
            )
            for item in local:
                records.append(RemoteCandidateRecord(**item))
        return RemoteCandidateResponse(
            protocol=CANDIDATE_PROTOCOL_VERSION,
            groups=groups,
            records=records,
        )

    async def query(self, spec: QueryRuntimeSpec, *, db: Any = None) -> dict[str, Any]:
        self.query_calls.append(spec)
        return {"mode": "rag_retrieval", "records": [], "total": 0}


def _model_payload(size: int, order: list[int] | None = None) -> dict[str, Any]:
    permutation = order or list(reversed(range(size)))
    return {
        "results": [
            {"index": index, "relevance_score": float(size - position)}
            for position, index in enumerate(permutation)
        ]
    }


def _model_spec() -> dict[str, Any]:
    return {
        "modelType": "rerank",
        "modelConfig": {
            "env": {
                "model": "custom",
                "model_id": "rerank-v1",
                "base_url": "http://rerank.local/v1",
                "api_key": "EMPTY",
            }
        },
        "rerankConfig": {"top_n": 100},
    }


def configure_rerank_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", ["http://rerank.local"]
    )
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_TOTAL_TIMEOUT_SECONDS", 2.0)
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_MODEL_TIMEOUT_SECONDS", 2.0)
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_MAX_CONCURRENCY", 4)
