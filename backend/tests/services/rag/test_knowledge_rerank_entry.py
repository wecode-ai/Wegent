# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Real internal retrieval entry authorization and legacy-runtime contracts."""

from __future__ import annotations

import asyncio
import contextlib
import json
import time

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.api.endpoints.internal.rag import (
    InternalRetrieveRequest,
    _execute_internal_retrieve,
)
from app.core.config import settings
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.subtask_context import SubtaskContext
from app.models.user import User
from app.services.knowledge.retrieval_persistence import (
    retrieval_persistence_service,
)
from app.services.rag import ranking, rerank, rerank_policy
from app.services.rag.remote_gateway import (
    CandidateUnsupported,
    RemoteRagGateway,
)
from shared.models import (
    CANDIDATE_PROTOCOL_VERSION,
    RemoteCandidateGroup,
    RemoteCandidateRecord,
    RemoteCandidateResponse,
)
from tests.services.rag.knowledge_rerank_helpers import (
    _enable_policy,
    _model_kind,
    _model_payload,
    _record,
    _setup_kb,
)


@pytest.fixture(autouse=True)
def allow_rerank_test_target(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", ["http://rerank.local"]
    )
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_TOTAL_TIMEOUT_SECONDS", 2.0)
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_MODEL_TIMEOUT_SECONDS", 2.0)


def _session_factory(db: Session):
    @contextlib.contextmanager
    def factory():
        yield db

    return factory


def _subtask(db: Session, user: User) -> Subtask:
    subtask = Subtask(
        user_id=user.id,
        task_id=1,
        team_id=1,
        title="user",
        bot_ids=[],
        role=SubtaskRole.USER,
        prompt="question",
        message_id=1,
        parent_id=0,
        status=SubtaskStatus.COMPLETED,
        result={"value": "question"},
    )
    db.add(subtask)
    db.commit()
    db.refresh(subtask)
    return subtask


def _candidate_response(kb_id: int, records: list[dict]) -> RemoteCandidateResponse:
    return RemoteCandidateResponse(
        protocol=CANDIDATE_PROTOCOL_VERSION,
        groups=[
            RemoteCandidateGroup(
                knowledge_base_id=kb_id, count=len(records), total=len(records)
            )
        ],
        records=[RemoteCandidateRecord(**record) for record in records],
    )


def _request(user: User, kb, subtask: Subtask) -> InternalRetrieveRequest:
    return InternalRetrieveRequest(
        query="release checklist",
        user_id=user.id,
        knowledge_base_ids=[kb.id],
        max_results=2,
        route_mode="rag_retrieval",
        persistence_context={"user_subtask_id": subtask.id},
    )


@pytest.mark.asyncio
async def test_internal_entry_denies_read_revoked_before_model_send(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    subtask = _subtask(test_db, test_user)
    records = [
        _record(kb.id, docs[0].id, "alpha"),
        _record(kb.id, docs[1].id, "beta", score=0.8),
    ]
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        kb.is_active = False
        test_db.commit()
        return _candidate_response(kb.id, records)

    ordinary_calls = 0
    model_calls = 0

    async def ordinary(self, spec, *, db=None):
        nonlocal ordinary_calls
        ordinary_calls += 1
        return {"mode": "rag_retrieval", "records": [], "total": 0}

    async def post(endpoint, body, deadline):
        nonlocal model_calls
        model_calls += 1
        return _model_payload(2)

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", ordinary)
    monkeypatch.setattr(rerank, "_post_model", post)

    with pytest.raises(HTTPException) as error:
        await _execute_internal_retrieve(
            _request(test_user, kb, subtask),
            test_db,
            read_user_id=test_user.id,
            task_id=None,
        )
    assert error.value.status_code == 403
    assert model_calls == 0
    assert ordinary_calls == 0
    assert (
        test_db.query(SubtaskContext)
        .filter(SubtaskContext.subtask_id == subtask.id)
        .count()
        == 0
    )


@pytest.mark.asyncio
async def test_internal_entry_denies_read_revoked_after_model_result(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    subtask = _subtask(test_db, test_user)
    records = [
        _record(kb.id, docs[0].id, "alpha"),
        _record(kb.id, docs[1].id, "beta", score=0.8),
    ]
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        return _candidate_response(kb.id, records)

    ordinary_calls = 0

    async def ordinary(self, spec, *, db=None):
        nonlocal ordinary_calls
        ordinary_calls += 1
        return {"mode": "rag_retrieval", "records": [], "total": 0}

    async def post(endpoint, body, deadline):
        kb.is_active = False
        test_db.commit()
        return _model_payload(2)

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", ordinary)
    monkeypatch.setattr(rerank, "_post_model", post)

    with pytest.raises(HTTPException) as error:
        await _execute_internal_retrieve(
            _request(test_user, kb, subtask),
            test_db,
            read_user_id=test_user.id,
            task_id=None,
        )
    assert error.value.status_code == 403
    assert ordinary_calls == 0
    assert (
        test_db.query(SubtaskContext)
        .filter(SubtaskContext.subtask_id == subtask.id)
        .count()
        == 0
    )


@pytest.mark.asyncio
async def test_internal_entry_denies_read_revoked_immediately_before_storage(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    subtask = _subtask(test_db, test_user)
    records = [
        _record(kb.id, docs[0].id, "alpha"),
        _record(kb.id, docs[1].id, "beta", score=0.8),
    ]
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        return _candidate_response(kb.id, records)

    async def ordinary(self, spec, *, db=None):
        return {"mode": "rag_retrieval", "records": [], "total": 0}

    async def post(endpoint, body, deadline):
        return _model_payload(2)

    original_persist = retrieval_persistence_service.persist_retrieval_result

    def wrapped_persist(*args, **kwargs):
        kb.is_active = False
        test_db.commit()
        return original_persist(*args, **kwargs)

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", ordinary)
    monkeypatch.setattr(rerank, "_post_model", post)
    monkeypatch.setattr(
        retrieval_persistence_service, "persist_retrieval_result", wrapped_persist
    )

    with pytest.raises(HTTPException) as error:
        await _execute_internal_retrieve(
            _request(test_user, kb, subtask),
            test_db,
            read_user_id=test_user.id,
            task_id=None,
        )
    assert error.value.status_code == 403
    assert (
        test_db.query(SubtaskContext)
        .filter(SubtaskContext.subtask_id == subtask.id)
        .count()
        == 0
    )


@pytest.mark.asyncio
async def test_internal_entry_old_runtime_falls_back_to_ordinary_query(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    subtask = _subtask(test_db, test_user)
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        raise CandidateUnsupported("old runtime")

    ordinary_calls = 0
    model_calls = 0

    async def ordinary(self, spec, *, db=None):
        nonlocal ordinary_calls
        ordinary_calls += 1
        return {
            "mode": "rag_retrieval",
            "records": [_record(kb.id, docs[0].id, "alpha")],
            "total": 1,
            "total_estimated_tokens": 1,
        }

    async def post(endpoint, body, deadline):
        nonlocal model_calls
        model_calls += 1
        return _model_payload(2)

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", ordinary)
    monkeypatch.setattr(rerank, "_post_model", post)

    response = await _execute_internal_retrieve(
        InternalRetrieveRequest(
            query="release checklist",
            user_id=test_user.id,
            knowledge_base_ids=[kb.id],
            max_results=2,
            route_mode="rag_retrieval",
        ),
        test_db,
        read_user_id=test_user.id,
        task_id=None,
    )
    assert ordinary_calls == 1
    assert model_calls == 0
    assert response.mode == "rag_retrieval"
    assert [record.content for record in response.records] == ["alpha"]


@pytest.mark.asyncio
async def test_internal_entry_document_names_scope_allows_multi_library_rerank(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb_a, docs_a = _setup_kb(
        test_db, test_user, name="names-a", doc_names=("alpha.md",)
    )
    kb_b, docs_b = _setup_kb(test_db, test_user, name="names-b", doc_names=("beta.md",))
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))
    observed_scopes: list[tuple[int, ...] | None] = []

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        observed_scopes.append(tuple(spec.scope.document_ids) if spec.scope else None)
        records = [
            RemoteCandidateRecord(**_record(kb_a.id, docs_a[0].id, "alpha")),
            RemoteCandidateRecord(**_record(kb_b.id, docs_b[0].id, "beta")),
        ]
        groups = [
            RemoteCandidateGroup(knowledge_base_id=kb_a.id, count=1, total=1),
            RemoteCandidateGroup(knowledge_base_id=kb_b.id, count=1, total=1),
        ]
        return RemoteCandidateResponse(
            protocol=CANDIDATE_PROTOCOL_VERSION, groups=groups, records=records
        )

    async def ordinary(self, spec, *, db=None):
        raise AssertionError("ordinary retrieval must not run")

    async def post(endpoint, body, deadline):
        return _model_payload(len(json.loads(body)["documents"]))

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", ordinary)
    monkeypatch.setattr(rerank, "_post_model", post)
    response = await _execute_internal_retrieve(
        InternalRetrieveRequest(
            query="release checklist",
            user_id=test_user.id,
            knowledge_base_ids=[kb_a.id, kb_b.id],
            document_names=["alpha.md", "beta.md"],
            max_results=2,
            route_mode="rag_retrieval",
        ),
        test_db,
        read_user_id=test_user.id,
        task_id=None,
    )
    assert len(observed_scopes) == 1
    assert set(observed_scopes[0] or ()) == {docs_a[0].id, docs_b[0].id}
    assert {record.document_id for record in response.records} == {
        docs_a[0].id,
        docs_b[0].id,
    }


@pytest.mark.asyncio
async def test_internal_entry_multi_group_old_runtime_preserves_remaining_deadline(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.api.endpoints.internal.rag import KnowledgeBaseScopePayload

    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb_a, docs_a = _setup_kb(test_db, test_user, name="kb-a", doc_names=("a",))
    kb_b, docs_b = _setup_kb(test_db, test_user, name="kb-b", doc_names=("b",))
    subtask = _subtask(test_db, test_user)
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        raise CandidateUnsupported("old runtime")

    ordinary_specs = []

    async def ordinary(self, spec, *, db=None):
        ordinary_specs.append(spec)
        records = [
            _record(
                spec.knowledge_base_ids[0],
                (docs_a if spec.knowledge_base_ids[0] == kb_a.id else docs_b)[0].id,
                "ordinary",
            )
        ]
        return {
            "mode": "rag_retrieval",
            "records": records,
            "total": len(records),
            "total_estimated_tokens": 1,
        }

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", ordinary)
    request = InternalRetrieveRequest(
        query="release checklist",
        user_id=test_user.id,
        max_results=2,
        route_mode="rag_retrieval",
        knowledge_base_scopes=[
            KnowledgeBaseScopePayload(
                knowledge_base_id=kb_a.id,
                scope_restricted=True,
                document_ids=[docs_a[0].id],
            ),
            KnowledgeBaseScopePayload(
                knowledge_base_id=kb_b.id,
                scope_restricted=True,
                document_ids=[docs_b[0].id],
            ),
        ],
        persistence_context={"user_subtask_id": subtask.id},
    )
    response = await _execute_internal_retrieve(
        request, test_db, read_user_id=test_user.id, task_id=None
    )
    assert len(ordinary_specs) == 2
    deadlines = [spec.query_deadline for spec in ordinary_specs]
    assert all(isinstance(item, float) for item in deadlines)
    assert len(set(deadlines)) == 1
    assert response.total == 2
    assert [record.content for record in response.records] == ["ordinary", "ordinary"]


@pytest.mark.asyncio
async def test_internal_entry_expired_fallback_sends_no_http_request(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_TOTAL_TIMEOUT_SECONDS", 0.5)

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        await asyncio.sleep(max(0.0, deadline - time.monotonic()) + 0.01)
        raise CandidateUnsupported("old runtime")

    async def fail_post(self, path, payload, *, submit_index=False):
        raise AssertionError("expired fallback must not send HTTP")

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "_post_model", fail_post)
    with pytest.raises(HTTPException) as error:
        await _execute_internal_retrieve(
            _request(test_user, kb, _subtask(test_db, test_user)),
            test_db,
            read_user_id=test_user.id,
            task_id=None,
        )
    assert error.value.status_code == 504


@pytest.mark.asyncio
async def test_internal_entry_model_approval_revoked_before_storage_falls_back(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.models.system_config import SystemConfig

    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    subtask = _subtask(test_db, test_user)
    records = [
        _record(kb.id, docs[0].id, "ranked-alpha"),
        _record(kb.id, docs[1].id, "ranked-beta", score=0.8),
    ]
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))
    model_calls = 0
    ordinary_calls = 0

    async def candidates(self, spec, *, windows, deadline, byte_budget):
        return _candidate_response(kb.id, records)

    async def ordinary(self, spec, *, db=None):
        nonlocal ordinary_calls
        ordinary_calls += 1
        return {
            "mode": "rag_retrieval",
            "records": [_record(kb.id, docs[0].id, "ordinary-alpha")],
            "total": 1,
            "total_estimated_tokens": 1,
        }

    async def post(endpoint, body, deadline):
        nonlocal model_calls
        model_calls += 1
        return _model_payload(2)

    original_persist = retrieval_persistence_service.persist_retrieval_result
    revoked = {"done": False}

    def wrapped_persist(*args, **kwargs):
        if not revoked["done"]:
            row = (
                test_db.query(SystemConfig)
                .filter(SystemConfig.config_key == "knowledge_rerank_policy")
                .one()
            )
            row.config_value = {**row.config_value, "enabled": False}
            test_db.commit()
            revoked["done"] = True
        return original_persist(*args, **kwargs)

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", ordinary)
    monkeypatch.setattr(rerank, "_post_model", post)
    monkeypatch.setattr(
        retrieval_persistence_service, "persist_retrieval_result", wrapped_persist
    )
    response = await _execute_internal_retrieve(
        _request(test_user, kb, subtask),
        test_db,
        read_user_id=test_user.id,
        task_id=None,
    )
    assert model_calls == 1
    assert ordinary_calls == 1
    assert revoked["done"] is True
    assert [record.content for record in response.records] == ["ordinary-alpha"]
    assert all(record.rerank_rank is None for record in response.records)
    context = (
        test_db.query(SubtaskContext)
        .filter(SubtaskContext.subtask_id == subtask.id)
        .one()
    )
    payload = json.loads(context.extracted_text)
    assert [chunk["content"] for chunk in payload["chunks"]] == ["ordinary-alpha"]
