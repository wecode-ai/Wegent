# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Offline regression for candidate windows and the runtime top_k handoff."""

from __future__ import annotations

import json
from typing import Any

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.api.endpoints.internal.rag import (
    InternalRetrieveRequest,
    KnowledgeBaseScopePayload,
    _execute_internal_retrieve,
)
from app.models.kind import Kind
from app.models.user import User
from app.services.rag import ranking, rerank
from app.services.rag.remote_gateway import RemoteRagGateway
from app.services.rag.runtime_specs import QueryRuntimeSpec
from shared.knowledge_module.operations import (
    QueryTarget,
    query_candidates,
    query_documents,
)
from shared.models import RemoteCandidateGroup, RemoteCandidateRecord
from shared.models.knowledge_runtime_protocol import (
    CANDIDATE_PROTOCOL_VERSION,
    RemoteCandidateResponse,
)
from tests.services.rag.knowledge_rerank_helpers import (
    _enable_policy,
    _model_kind,
    _model_payload,
    _record,
    _session_factory,
    _setup_kb,
    _spec,
    configure_rerank_settings,
)


@pytest.fixture(autouse=True)
def fast_rerank_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    configure_rerank_settings(monkeypatch)


def _configure_kb(db: Session, kb: Kind, *, top_k: int, threshold: float) -> None:
    config = dict(kb.json)
    spec = dict(config["spec"])
    retrieval = dict(spec["retrievalConfig"])
    retrieval.update({"top_k": top_k, "score_threshold": threshold})
    kb.json = {**config, "spec": {**spec, "retrievalConfig": retrieval}}
    db.commit()
    db.refresh(kb)


class _RetrievalAdapter:
    def __init__(self, records: list[dict[str, Any]]) -> None:
        self.records = records
        self.configs: list[tuple[int, float, str | None, list[int] | None]] = []
        self.returned: list[int] = []

    async def execute(self, **kwargs: Any) -> dict[str, Any]:
        config = kwargs["retrieval_config"]
        top_k = int(config["top_k"])
        threshold = float(config["score_threshold"])
        scope = kwargs.get("scope")
        allowed = (
            set(scope.document_ids)
            if scope is not None and scope.document_ids is not None
            else None
        )
        self.configs.append(
            (
                top_k,
                threshold,
                config.get("retrieval_mode"),
                sorted(allowed) if allowed is not None else None,
            )
        )
        matching = [
            record
            for record in self.records
            if record["score"] >= threshold
            and (allowed is None or record["document_id"] in allowed)
        ]
        matching.sort(key=lambda record: record["score"], reverse=True)
        local = matching[:top_k]
        self.returned.append(len(local))
        return {"records": local, "total": len(matching)}


class _RuntimeHarness:
    """Execute the real shared candidate operation at the runtime boundary."""

    def __init__(
        self,
        adapters: dict[int, _RetrievalAdapter],
        configs: dict[int, tuple[int, float]],
    ) -> None:
        self.adapters = adapters
        self.configs = configs
        self.windows: list[dict[str, int]] = []
        self.returned: list[int] = []
        self.ordinary_calls = 0

    def _targets(self, spec: QueryRuntimeSpec) -> list[QueryTarget]:
        document_ids = spec.scope.document_ids if spec.scope is not None else None
        return [
            QueryTarget(
                adapter=self.adapters[kb_id],
                knowledge_id=str(kb_id),
                retrieval_config={
                    "top_k": self.configs[kb_id][0],
                    "score_threshold": self.configs[kb_id][1],
                    "retrieval_mode": "vector",
                },
                document_ids=document_ids,
            )
            for kb_id in spec.knowledge_base_ids
        ]

    async def query_candidates(
        self,
        spec: QueryRuntimeSpec,
        *,
        windows: dict[str, int],
        deadline: float,
        byte_budget: Any,
    ) -> RemoteCandidateResponse:
        del deadline, byte_budget
        self.windows.append(dict(windows))
        result = await query_candidates(
            self._targets(spec),
            query=spec.query,
            windows=windows,
            max_results=spec.max_results,
            deduplicate_by_document=spec.deduplicate_by_document,
        )
        self.returned.append(len(result["records"]))
        groups = [RemoteCandidateGroup(**group) for group in result["groups"]]
        records = [
            RemoteCandidateRecord(
                content=item.get("content", ""),
                title=item.get("title", ""),
                score=item.get("score"),
                metadata=item.get("metadata"),
                knowledge_base_id=int(item["knowledge_id"]),
                document_id=int(item["document_id"]),
            )
            for item in result["records"]
        ]
        return RemoteCandidateResponse(
            protocol=CANDIDATE_PROTOCOL_VERSION,
            groups=groups,
            records=records,
            total_estimated_tokens=result["total_estimated_tokens"],
        )

    async def query(
        self, spec: QueryRuntimeSpec, *, db: Session | None = None
    ) -> dict[str, Any]:
        del db
        self.ordinary_calls += 1
        result = await query_documents(
            self._targets(spec),
            query=spec.query,
            max_results=spec.max_results,
            deduplicate_by_document=spec.deduplicate_by_document,
        )
        records = [
            {**item, "knowledge_base_id": int(item["knowledge_id"])}
            for item in result["records"]
        ]
        return {
            "mode": "rag_retrieval",
            "records": records,
            "total": result["total"],
            "total_estimated_tokens": result["total_estimated_tokens"],
        }


def _install_harness(
    monkeypatch: pytest.MonkeyPatch, db: Session, harness: _RuntimeHarness
) -> None:
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(db))
    monkeypatch.setattr(RemoteRagGateway, "query_candidates", harness.query_candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", harness.query)


def _request(user: User, max_results: int, **kwargs: Any) -> InternalRetrieveRequest:
    return InternalRetrieveRequest(
        query="release checklist",
        user_id=user.id,
        max_results=max_results,
        route_mode="rag_retrieval",
        **kwargs,
    )


def _install_model(
    monkeypatch: pytest.MonkeyPatch, priority: dict[str, int]
) -> list[list[str]]:
    calls: list[list[str]] = []

    async def post(endpoint, body, deadline):
        documents = json.loads(body)["documents"]
        calls.append(documents)
        order = sorted(
            range(len(documents)),
            key=lambda index: priority.get(documents[index], 1000),
        )
        return _model_payload(len(documents), order)

    monkeypatch.setattr(rerank, "_post_model", post)
    return calls


def _records_for_docs(
    kb: Kind, docs: list[Any], prefix: str, step: float = 0.1
) -> list[dict[str, Any]]:
    return [
        _record(
            kb.id,
            document.id,
            f"{prefix}{index}",
            score=round(0.9 - index * step, 4),
        )
        for index, document in enumerate(docs)
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    (
        "limit",
        "top_k",
        "threshold",
        "prefix",
        "doc_count",
        "step",
        "window",
        "returned",
        "priority",
        "expected",
    ),
    [
        (
            3,
            3,
            0.2,
            "a-",
            9,
            0.1,
            12,
            8,
            {"a-6": 0, "a-0": 1, "a-1": 2},
            ["a-6", "a-0", "a-1"],
        ),
        (
            5,
            5,
            0.05,
            "b-",
            12,
            0.05,
            20,
            12,
            {"b-9": 0, "b-0": 1, "b-1": 2, "b-2": 3, "b-3": 4},
            ["b-9", "b-0", "b-1", "b-2", "b-3"],
        ),
    ],
)
async def test_single_library_uses_plan_window(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    limit: int,
    top_k: int,
    threshold: float,
    prefix: str,
    doc_count: int,
    step: float,
    window: int,
    returned: int,
    priority: dict[str, int],
    expected: list[str],
) -> None:
    model = _model_kind(test_db)
    kb, docs = _setup_kb(
        test_db,
        test_user,
        name=f"single-{prefix}",
        doc_names=tuple(f"{prefix}{index}" for index in range(doc_count)),
    )
    _configure_kb(test_db, kb, top_k=top_k, threshold=threshold)
    adapter = _RetrievalAdapter(_records_for_docs(kb, docs, prefix, step))
    harness = _RuntimeHarness({kb.id: adapter}, {kb.id: (top_k, threshold)})
    _install_harness(monkeypatch, test_db, harness)
    _enable_policy(test_db, model)
    model_calls = _install_model(monkeypatch, priority)

    response = await _execute_internal_retrieve(
        _request(test_user, limit, knowledge_base_ids=[kb.id]),
        test_db,
        read_user_id=test_user.id,
        task_id=None,
    )
    assert adapter.configs == [(window, threshold, "vector", None)]
    assert harness.windows == [{str(kb.id): window}]
    assert harness.returned == [returned]
    assert len(model_calls) == 1
    assert len(model_calls[0]) == returned
    assert [record.content for record in response.records] == expected
    assert [record.rerank_rank for record in response.records] == list(
        range(1, limit + 1)
    )


@pytest.mark.asyncio
async def test_single_library_off_and_timeout_keep_window_and_call_counts(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    kb, docs = _setup_kb(
        test_db,
        test_user,
        name="off-timeout",
        doc_names=tuple(f"a-{index}" for index in range(9)),
    )
    _configure_kb(test_db, kb, top_k=3, threshold=0.2)
    adapter = _RetrievalAdapter(_records_for_docs(kb, docs, "a-"))
    harness = _RuntimeHarness({kb.id: adapter}, {kb.id: (3, 0.2)})
    _install_harness(monkeypatch, test_db, harness)

    async def fail_post(endpoint, body, deadline):
        raise AssertionError("disabled rerank must not call the model")

    monkeypatch.setattr(rerank, "_post_model", fail_post)
    await _execute_internal_retrieve(
        _request(test_user, 3, knowledge_base_ids=[kb.id]),
        test_db,
        read_user_id=test_user.id,
        task_id=None,
    )
    assert harness.windows == []
    assert harness.ordinary_calls == 1
    assert adapter.configs[-1][0] == 3

    _enable_policy(test_db, model)
    timeout_calls = 0

    async def timeout_post(endpoint, body, deadline):
        nonlocal timeout_calls
        timeout_calls += 1
        raise TimeoutError("model timeout")

    monkeypatch.setattr(rerank, "_post_model", timeout_post)
    harness.windows.clear()
    harness.returned.clear()
    await _execute_internal_retrieve(
        _request(test_user, 3, knowledge_base_ids=[kb.id]),
        test_db,
        read_user_id=test_user.id,
        task_id=None,
    )
    assert timeout_calls == 1
    assert harness.ordinary_calls == 1
    assert adapter.configs[-1][0] == 12
    assert harness.windows == [{str(kb.id): 12}]
    assert harness.returned == [8]


@pytest.mark.asyncio
@pytest.mark.parametrize("scoped", [False, True])
async def test_multi_library_and_scoped_groups_use_plan_windows(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    scoped: bool,
) -> None:
    model = _model_kind(test_db)
    kb_a, docs_a = _setup_kb(
        test_db,
        test_user,
        name=f"multi-a-{scoped}",
        doc_names=tuple(f"a-{index}" for index in range(9)),
    )
    kb_b, docs_b = _setup_kb(
        test_db, test_user, name=f"multi-b-{scoped}", doc_names=("b-0", "b-1")
    )
    _configure_kb(test_db, kb_a, top_k=3, threshold=0.2)
    _configure_kb(test_db, kb_b, top_k=4, threshold=0.01)
    adapter_a = _RetrievalAdapter(_records_for_docs(kb_a, docs_a, "a-"))
    adapter_b = _RetrievalAdapter(
        [
            _record(kb_b.id, docs_b[0].id, "b-0", score=0.05),
            _record(kb_b.id, docs_b[1].id, "b-1", score=0.005),
        ]
    )
    harness = _RuntimeHarness(
        {kb_a.id: adapter_a, kb_b.id: adapter_b},
        {kb_a.id: (3, 0.2), kb_b.id: (4, 0.01)},
    )
    _install_harness(monkeypatch, test_db, harness)
    _enable_policy(test_db, model)
    model_calls = _install_model(monkeypatch, {"b-0": 0, "a-5": 1, "a-0": 2})

    if scoped:
        scope_a = [document.id for document in docs_a[:6]]
        scope_b = [document.id for document in docs_b]
        request = _request(
            test_user,
            3,
            knowledge_base_scopes=[
                KnowledgeBaseScopePayload(
                    knowledge_base_id=kb_a.id,
                    scope_restricted=True,
                    document_ids=scope_a,
                ),
                KnowledgeBaseScopePayload(
                    knowledge_base_id=kb_b.id,
                    scope_restricted=True,
                    document_ids=scope_b,
                ),
            ],
        )
        expected_windows = [{str(kb_a.id): 12}, {str(kb_b.id): 12}]
        expected_returns = [6, 1]
        expected_a_return = 6
    else:
        scope_a = scope_b = None
        request = _request(test_user, 3, knowledge_base_ids=[kb_a.id, kb_b.id])
        expected_windows = [{str(kb_a.id): 12, str(kb_b.id): 12}]
        expected_returns = [9]
        expected_a_return = 8

    response = await _execute_internal_retrieve(
        request, test_db, read_user_id=test_user.id, task_id=None
    )
    assert adapter_a.configs == [
        (12, 0.2, "vector", sorted(scope_a) if scope_a else None)
    ]
    assert adapter_b.configs == [
        (12, 0.01, "vector", sorted(scope_b) if scope_b else None)
    ]
    assert harness.windows == expected_windows
    assert harness.returned == expected_returns
    assert (adapter_a.returned, adapter_b.returned) == ([expected_a_return], [1])
    assert len(model_calls) == 1
    assert len(model_calls[0]) == sum(expected_returns)
    assert [(record.content, record.document_id) for record in response.records] == [
        ("b-0", docs_b[0].id),
        ("a-5", docs_a[5].id),
        ("a-0", docs_a[0].id),
    ]


@pytest.mark.asyncio
async def test_non_dedup_low_library_does_not_refill_overflow_into_502(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb_a, docs_a = _setup_kb(
        test_db,
        test_user,
        name="overflow-a",
        doc_names=tuple(f"a-{index}" for index in range(10)),
    )
    kb_b, docs_b = _setup_kb(test_db, test_user, name="overflow-b", doc_names=("b-0",))
    _configure_kb(test_db, kb_a, top_k=1, threshold=0.0)
    _configure_kb(test_db, kb_b, top_k=1, threshold=0.0)
    adapter_a = _RetrievalAdapter(_records_for_docs(kb_a, docs_a, "a-", step=0.05))
    adapter_b = _RetrievalAdapter(_records_for_docs(kb_b, docs_b, "b-", step=0.05))
    harness = _RuntimeHarness(
        {kb_a.id: adapter_a, kb_b.id: adapter_b},
        {kb_a.id: (10, 0.0), kb_b.id: (1, 0.0)},
    )
    _install_harness(monkeypatch, test_db, harness)
    _install_model(monkeypatch, {})
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[kb_a.id, kb_b.id],
        query="release checklist",
        max_results=2,
        route_mode="rag_retrieval",
        user_id=test_user.id,
    )
    result = await ranking.try_rank(
        harness,
        [spec],
        actor=test_user.id,
        session_factory=_session_factory(test_db),
    )
    assert result is not None
    assert harness.windows == [{str(kb_a.id): 8, str(kb_b.id): 8}]
    assert adapter_a.returned == [10]
    assert adapter_b.returned == [1]


@pytest.mark.asyncio
async def test_document_dedup_keeps_dedup_window_and_unique_documents(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    kb, docs = _setup_kb(
        test_db,
        test_user,
        name="dedup-kb",
        doc_names=("doc-a", "doc-b", "doc-c", "doc-d"),
    )
    _configure_kb(test_db, kb, top_k=3, threshold=0.5)
    adapter = _RetrievalAdapter(
        [
            _record(kb.id, docs[0].id, "a-1", score=0.99, chunk=1),
            _record(kb.id, docs[0].id, "a-2", score=0.95, chunk=2),
            _record(kb.id, docs[1].id, "b-1", score=0.9, chunk=1),
            _record(kb.id, docs[1].id, "b-2", score=0.85, chunk=2),
            _record(kb.id, docs[2].id, "c-1", score=0.6, chunk=1),
            _record(kb.id, docs[3].id, "d-low", score=0.2, chunk=1),
        ]
    )
    harness = _RuntimeHarness({kb.id: adapter}, {kb.id: (3, 0.5)})
    _enable_policy(test_db, model)
    model_calls = _install_model(monkeypatch, {"a-2": 0, "b-1": 1, "a-1": 2})

    result = await ranking.try_rank(
        harness,
        [_spec(kb, test_user.id, max_results=2, deduplicate=True)],
        actor=test_user.id,
        session_factory=_session_factory(test_db),
    )
    assert result is not None
    assert adapter.configs == [(8, 0.5, "vector", None)]
    assert harness.windows == [{str(kb.id): 8}]
    assert harness.returned == [5]
    assert adapter.returned == [5]
    assert len(model_calls) == 1
    assert len(model_calls[0]) == 5
    assert [(item["content"], item["document_id"]) for item in result["records"]] == [
        ("a-2", docs[0].id),
        ("b-1", docs[1].id),
    ]


@pytest.mark.asyncio
async def test_revoked_read_during_candidates_denies_without_fallback(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    kb, docs = _setup_kb(
        test_db,
        test_user,
        name="deny-kb",
        doc_names=tuple(f"deny-{index}" for index in range(4)),
    )
    _configure_kb(test_db, kb, top_k=3, threshold=0.2)
    adapter = _RetrievalAdapter(_records_for_docs(kb, docs, "deny-"))
    harness = _RuntimeHarness({kb.id: adapter}, {kb.id: (3, 0.2)})
    _install_harness(monkeypatch, test_db, harness)
    _enable_policy(test_db, model)
    model_calls = _install_model(monkeypatch, {})
    original_candidates = harness.query_candidates

    async def revoking_candidates(self, spec, *, windows, deadline, byte_budget):
        kb.is_active = False
        test_db.commit()
        return await original_candidates(
            spec, windows=windows, deadline=deadline, byte_budget=byte_budget
        )

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", revoking_candidates)
    with pytest.raises(HTTPException) as error:
        await _execute_internal_retrieve(
            _request(test_user, 3, knowledge_base_ids=[kb.id]),
            test_db,
            read_user_id=test_user.id,
            task_id=None,
        )
    assert error.value.status_code == 403
    assert model_calls == []
    assert harness.ordinary_calls == 0
    assert adapter.configs[-1][0] == 12
    assert harness.windows == [{str(kb.id): 12}]
