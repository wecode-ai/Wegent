# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0


from __future__ import annotations

import asyncio
import contextlib
import json
import time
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
from shared.knowledge_module.ranking import has_valid_rerank_order
from shared.models import (
    CANDIDATE_PROTOCOL_VERSION,
    RemoteAuthorizedRetrievalResources,
    RemoteCandidateGroup,
    RemoteCandidateRecord,
    RemoteCandidateResponse,
    RemoteRetrievalResourceRef,
    RetrievalScope,
)
from tests.services.rag.knowledge_rerank_helpers import (
    FakeGateway,
    _enable_policy,
    _model_kind,
    _model_payload,
    _model_spec,
    _record,
    _session_factory,
    _setup_kb,
    _spec,
    configure_rerank_settings,
)
from tests.utils.retrieval_resources import embedding_model_kind, retriever_kind


@pytest.fixture(autouse=True)
def fast_rerank_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    configure_rerank_settings(monkeypatch)


@pytest.mark.asyncio
async def test_try_rank_one_model_request_across_groups_and_final_order(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb_a, docs_a = _setup_kb(test_db, test_user, name="kb-a", doc_names=("a",))
    kb_b, docs_b = _setup_kb(test_db, test_user, name="kb-b", doc_names=("b",))
    gateway = FakeGateway(
        {
            kb_a.id: [_record(kb_a.id, docs_a[0].id, "alpha", score=0.9)],
            kb_b.id: [_record(kb_b.id, docs_b[0].id, "beta", score=0.8)],
        }
    )
    specs = [
        _spec(kb_a, test_user.id, max_results=2),
        _spec(kb_b, test_user.id, max_results=2),
    ]
    model_calls: list[dict[str, Any]] = []

    async def fake_post(endpoint, body, deadline):
        payload = json.loads(body)
        model_calls.append(payload)
        return _model_payload(len(payload["documents"]), [1, 0])

    monkeypatch.setattr(rerank, "_post_model", fake_post)
    result = await ranking.try_rank(
        gateway,
        specs,
        actor=test_user.id,
        session_factory=_session_factory(test_db),
    )
    assert result is not None
    assert len(gateway.calls) == 2
    assert len(model_calls) == 1
    assert [item["content"] for item in result["records"]] == ["beta", "alpha"]
    assert [item["rerank_rank"] for item in result["records"]] == [1, 2]
    assert result["records"][0]["score"] == 0.8
    assert result["records"][1]["score"] == 0.9

    async def bad_post(endpoint, body, deadline):
        model_calls.append({"bad": True})
        raise TimeoutError("model timed out")

    model_calls.clear()
    monkeypatch.setattr(rerank, "_post_model", bad_post)
    fallback = await ranking.try_rank(
        gateway,
        specs,
        actor=test_user.id,
        session_factory=_session_factory(test_db),
    )
    assert fallback is not None
    assert len(model_calls) == 1
    assert [item["content"] for item in fallback["records"]] == ["alpha", "beta"]
    assert [item["score"] for item in fallback["records"]] == [0.9, 0.8]
    assert has_valid_rerank_order(fallback["records"])


@pytest.mark.asyncio
async def test_document_dedup_prefers_same_document_second_chunk_after_rerank(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("doc-a", "doc-b"))
    records = [
        _record(kb.id, docs[0].id, "a-first", score=0.95, chunk=1),
        _record(kb.id, docs[0].id, "a-second", score=0.8, chunk=2),
        _record(kb.id, docs[1].id, "b-first", score=0.9, chunk=1),
    ]
    gateway = FakeGateway({kb.id: records})
    spec = _spec(kb, test_user.id, max_results=2, deduplicate=True)

    async def fake_post(endpoint, body, deadline):
        payload = json.loads(body)
        order = [
            payload["documents"].index("a-second"),
            payload["documents"].index("b-first"),
            payload["documents"].index("a-first"),
        ]
        return _model_payload(len(payload["documents"]), order)

    monkeypatch.setattr(rerank, "_post_model", fake_post)
    result = await ranking.try_rank(
        gateway,
        [spec],
        actor=test_user.id,
        session_factory=_session_factory(test_db),
    )
    assert result is not None
    assert [item["content"] for item in result["records"]] == [
        "a-second",
        "b-first",
    ]


@pytest.mark.asyncio
async def test_try_rank_revocation_before_send_discards_batch(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    gateway = FakeGateway(
        {
            kb.id: [
                _record(kb.id, docs[0].id, "alpha"),
                _record(kb.id, docs[1].id, "beta", score=0.8),
            ]
        }
    )

    def revoke() -> None:
        docs[0].is_active = False
        test_db.commit()

    gateway.on_cancel = revoke
    model_calls = 0

    async def fake_post(endpoint, body, deadline):
        nonlocal model_calls
        model_calls += 1
        return _model_payload(2)

    monkeypatch.setattr(rerank, "_post_model", fake_post)
    with pytest.raises(rerank.RerankAccessDenied):
        await ranking.try_rank(
            gateway,
            [_spec(kb, test_user.id)],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )
    assert model_calls == 0


@pytest.mark.asyncio
async def test_try_rank_revocation_after_model_discards_result(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb_a, docs_a = _setup_kb(test_db, test_user, name="kb-a", doc_names=("a",))
    kb_b, docs_b = _setup_kb(test_db, test_user, name="kb-b", doc_names=("b",))
    gateway = FakeGateway(
        {
            kb_a.id: [_record(kb_a.id, docs_a[0].id, "alpha")],
            kb_b.id: [_record(kb_b.id, docs_b[0].id, "beta")],
        }
    )

    async def fake_post(endpoint, body, deadline):
        docs_b[0].is_active = False
        test_db.commit()
        return _model_payload(2)

    monkeypatch.setattr(rerank, "_post_model", fake_post)
    with pytest.raises(rerank.RerankAccessDenied):
        await ranking.try_rank(
            gateway,
            [
                _spec(kb_a, test_user.id, max_results=2),
                _spec(kb_b, test_user.id, max_results=2),
            ],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )


@pytest.mark.asyncio
async def test_try_rank_unsupported_falls_back_and_overflow_discards(
    test_db: Session, test_user: User
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, _docs = _setup_kb(test_db, test_user)
    spec = _spec(kb, test_user.id)

    class UnsupportedGateway(FakeGateway):
        async def query_candidates(self, *args, **kwargs):
            raise CandidateUnsupported("old runtime")

    assert (
        await ranking.try_rank(
            UnsupportedGateway({}),
            [spec],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )
        is None
    )
    assert spec.query_deadline is not None

    class OverflowGateway(FakeGateway):
        async def query_candidates(self, *args, **kwargs):
            raise CandidateOverflow("too large")

    spec2 = _spec(kb, test_user.id)
    assert (
        await ranking.try_rank(
            OverflowGateway({}),
            [spec2],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )
        is None
    )
    assert spec2.query_deadline is not None


@pytest.mark.asyncio
async def test_try_rank_invalid_provenance_is_an_error_not_fallback(
    test_db: Session, test_user: User
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user)
    bad = _record(kb.id, docs[0].id, "alpha")
    bad["metadata"]["knowledge_id"] = "999"
    gateway = FakeGateway({kb.id: [bad]})
    with pytest.raises(RemoteRagGatewayError) as error:
        await ranking.try_rank(
            gateway,
            [_spec(kb, test_user.id)],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )
    assert error.value.status_code == 502


@pytest.mark.asyncio
async def test_verify_access_requires_direct_reader(
    test_db: Session, test_user: User
) -> None:
    other = User(
        user_name="other",
        password_hash="unused",
        email="other@example.com",
        is_active=True,
    )
    test_db.add(other)
    test_db.commit()
    test_db.refresh(other)
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, _docs = _setup_kb(test_db, test_user)
    spec = _spec(kb, other.id)
    with pytest.raises(rerank.RerankAccessDenied):
        rerank_access.verify_rerank_read_access(test_db, user_id=other.id, specs=[spec])


def test_scope_documents_follow_each_spec_library_ownership(
    test_db: Session, test_user: User
) -> None:
    kb_a, docs_a = _setup_kb(test_db, test_user, name="scope-a", doc_names=("a",))
    kb_b, docs_b = _setup_kb(test_db, test_user, name="scope-b", doc_names=("b",))

    def scoped_spec(
        knowledge_base_ids: list[int], document_ids: list[int]
    ) -> QueryRuntimeSpec:
        return QueryRuntimeSpec(
            knowledge_base_ids=knowledge_base_ids,
            query="release checklist",
            max_results=2,
            route_mode="rag_retrieval",
            user_id=test_user.id,
            scope=RetrievalScope(document_ids=document_ids),
        )

    for knowledge_base_ids, document_ids in (
        ([kb_a.id, kb_b.id], [docs_a[0].id]),
        ([kb_a.id, kb_b.id], [docs_a[0].id, docs_b[0].id]),
        ([kb_a.id], [docs_a[0].id]),
    ):
        rerank_access.verify_rerank_read_access(
            test_db,
            user_id=test_user.id,
            specs=[scoped_spec(knowledge_base_ids, document_ids)],
        )
    assert not rerank_access.validate_candidate_documents(
        test_db,
        [_record(kb_b.id, docs_a[0].id, "cross-library")],
        {kb_a.id: {docs_a[0].id}, kb_b.id: {docs_a[0].id}},
    )

    for specs in (
        [scoped_spec([kb_a.id], [docs_b[0].id])],
        [
            scoped_spec([kb_a.id], [docs_b[0].id]),
            scoped_spec([kb_b.id], [docs_b[0].id]),
        ],
        [scoped_spec([kb_a.id, kb_b.id], [docs_a[0].id, 999999])],
    ):
        with pytest.raises(rerank.RerankAccessDenied):
            rerank_access.verify_rerank_read_access(
                test_db, user_id=test_user.id, specs=specs
            )

    document = docs_a[0]
    for field, value in (
        ("status", DocumentStatus.DISABLED),
        ("is_active", False),
        ("source_type", "link"),
    ):
        document.status = DocumentStatus.ENABLED
        document.is_active = True
        document.source_type = "file"
        setattr(document, field, value)
        test_db.commit()
        with pytest.raises(rerank.RerankAccessDenied):
            rerank_access.verify_rerank_read_access(
                test_db,
                user_id=test_user.id,
                specs=[scoped_spec([kb_a.id, kb_b.id], [document.id])],
            )


@pytest.mark.asyncio
async def test_internal_scoped_retrieve_keeps_ranked_order_and_limit(
    monkeypatch,
) -> None:
    from app.api.endpoints.internal import rag as rag_endpoint
    from app.api.endpoints.internal.rag import (
        InternalRetrieveRequest,
        KnowledgeBaseScopePayload,
        _execute_scoped_retrieve,
    )

    request = InternalRetrieveRequest(
        user_id=7,
        query="q",
        max_results=2,
        knowledge_base_scopes=[
            KnowledgeBaseScopePayload(knowledge_base_id=1, scope_restricted=False)
        ],
    )
    ranked_records = [
        {
            "content": "ranked-first",
            "score": 0.1,
            "knowledge_base_id": 1,
            "document_id": 10,
            "rerank_rank": 1,
        },
        {
            "content": "ranked-second",
            "score": 0.99,
            "knowledge_base_id": 1,
            "document_id": 20,
            "rerank_rank": 2,
        },
    ]
    calls: list[list[Any]] = []

    async def fake_try_rank_specs(req, db, specs, *, task_id):
        calls.append(list(specs))
        return {
            "mode": "rag_retrieval",
            "records": ranked_records,
            "total": len(ranked_records),
            "total_estimated_tokens": 3,
        }

    monkeypatch.setattr(
        "app.api.endpoints.internal.rag.RagRuntimeResolver.build_query_runtime_spec",
        lambda _self, **kwargs: SimpleNamespace(
            route_mode=kwargs.get("route_mode", "rag_retrieval")
        ),
    )
    monkeypatch.setattr(
        rag_endpoint,
        "_finalize_query_runtime_spec",
        lambda runtime_spec, db, runtime_context: runtime_spec,
    )
    monkeypatch.setattr(rag_endpoint, "_try_rank_specs", fake_try_rank_specs)

    result = await _execute_scoped_retrieve(
        request=request,
        db=SimpleNamespace(),
        scopes=request.knowledge_base_scopes,
        resolved_document_ids=[],
        runtime_context=None,
        restricted_mode=False,
        read_user_id=7,
        task_id=None,
    )

    assert len(calls) == 1
    assert [item["content"] for item in result["records"]] == [
        "ranked-first",
        "ranked-second",
    ]
    assert [item["rerank_rank"] for item in result["records"]] == [1, 2]
    assert result["total"] == 2


@pytest.mark.asyncio
async def test_preflight_authorization_timeout_denies_instead_of_fallback(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services.rag import ranking as ranking_module

    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    gateway = FakeGateway(
        {
            kb.id: [
                _record(kb.id, docs[0].id, "alpha"),
                _record(kb.id, docs[1].id, "beta", score=0.8),
            ]
        }
    )
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_TOTAL_TIMEOUT_SECONDS", 0.02)

    def slow_prepare(*args, **kwargs):
        time.sleep(0.15)
        return None

    monkeypatch.setattr(ranking_module, "_prepare", slow_prepare)
    with pytest.raises(rerank.RerankAccessDenied):
        await ranking.try_rank(
            gateway,
            [_spec(kb, test_user.id)],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )


@pytest.mark.asyncio
async def test_candidate_fallback_rechecks_revoked_read_before_ordinary(
    test_db: Session, test_user: User
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, _docs = _setup_kb(test_db, test_user)
    spec = _spec(kb, test_user.id)

    class RevokingGateway(FakeGateway):
        async def query_candidates(self, *args, **kwargs):
            kb.is_active = False
            test_db.commit()
            raise CandidateUnsupported("old runtime")

    with pytest.raises(rerank.RerankAccessDenied):
        await ranking.try_rank(
            RevokingGateway({}),
            [spec],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )


def test_delegated_read_keeps_original_contract(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    other = User(
        user_name="delegated",
        password_hash="unused",
        email="delegated@example.com",
        is_active=True,
    )
    test_db.add(other)
    test_db.commit()
    test_db.refresh(other)
    kb, _docs = _setup_kb(test_db, test_user)
    spec = _spec(kb, other.id)
    spec.authorized_resources = []

    from app.services.chat import task_default_knowledge_bases

    monkeypatch.setattr(
        task_default_knowledge_bases,
        "resolve_task_default_knowledge_base_read_user_id",
        lambda db, task_id, user_id, knowledge_base_id: test_user.id,
    )
    rerank_access.verify_rerank_read_access(
        test_db,
        user_id=other.id,
        specs=[spec],
        task_id=77,
    )
    # The refreshed resources preserve the owner identity and actual model.
    assert spec.authorized_resources[0].index_owner_user_id == test_user.id

    monkeypatch.setattr(
        task_default_knowledge_bases,
        "resolve_task_default_knowledge_base_read_user_id",
        lambda db, task_id, user_id, knowledge_base_id: None,
    )
    with pytest.raises(rerank.RerankAccessDenied):
        rerank_access.verify_rerank_read_access(
            test_db,
            user_id=other.id,
            specs=[spec],
            task_id=77,
        )


@pytest.mark.asyncio
async def test_try_rank_preserves_deadline_and_stops_when_expired(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, _docs = _setup_kb(test_db, test_user)
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_TOTAL_TIMEOUT_SECONDS", 0.05)

    class SlowUnsupported(FakeGateway):
        async def query_candidates(self, *args, **kwargs):
            await asyncio.sleep(0.12)
            raise CandidateUnsupported("old runtime")

    spec = _spec(kb, test_user.id)
    result = await ranking.try_rank(
        SlowUnsupported({}),
        [spec],
        actor=test_user.id,
        session_factory=_session_factory(test_db),
    )
    assert result is None
    assert spec.query_deadline is not None
    assert spec.query_deadline < time.monotonic()

    from app.services.rag.remote_gateway import RemoteRagGateway

    async def fail_post(*args, **kwargs):
        raise AssertionError("expired deadline must not send HTTP")

    monkeypatch.setattr(RemoteRagGateway, "_post_model", fail_post)
    with pytest.raises(RemoteRagGatewayError) as error:
        await RemoteRagGateway(base_url="http://runtime.local").query(spec)
    assert error.value.status_code == 504
