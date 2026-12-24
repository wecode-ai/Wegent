# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Consumers of reranked retrieval: tool output, sources, and history."""

from __future__ import annotations

import json
import time

import pytest
from sqlalchemy.orm import Session

from app.api.endpoints.internal.rag import (
    InternalRetrieveRequest,
    _execute_internal_retrieve,
)
from app.core.config import settings
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.subtask_context import SubtaskContext
from app.models.user import User
from app.services.rag import ranking, rerank
from app.services.rag.remote_gateway import RemoteRagGateway
from chat_shell.services.streaming.core import StreamingState
from chat_shell.tools.builtin.knowledge_base import KnowledgeBaseTool
from chat_shell.tools.events import _extract_sources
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
    configure_rerank_settings,
)


@pytest.fixture(autouse=True)
def fast_rerank_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    configure_rerank_settings(monkeypatch)


def _subtask(db: Session, user: User) -> Subtask:
    subtask = Subtask(
        user_id=user.id,
        task_id=1,
        team_id=1,
        title="user",
        bot_ids=[],
        role=SubtaskRole.USER,
        prompt="release checklist",
        message_id=1,
        parent_id=0,
        status=SubtaskStatus.COMPLETED,
    )
    db.add(subtask)
    db.commit()
    db.refresh(subtask)
    return subtask


def _request(
    user: User, subtask: Subtask, kb_ids: list[int]
) -> InternalRetrieveRequest:
    return InternalRetrieveRequest(
        query="release checklist",
        user_id=user.id,
        knowledge_base_ids=kb_ids,
        max_results=2,
        route_mode="rag_retrieval",
        persistence_context={"user_subtask_id": subtask.id},
    )


def _patch_candidates(
    monkeypatch: pytest.MonkeyPatch, candidates: dict[int, list[dict]]
) -> None:
    async def query_candidates(self, spec, *, windows, deadline, byte_budget):
        groups = []
        records = []
        for kb_id in spec.knowledge_base_ids:
            local = candidates.get(kb_id, [])[: windows[str(kb_id)]]
            groups.append(
                RemoteCandidateGroup(
                    knowledge_base_id=kb_id, count=len(local), total=len(local)
                )
            )
            records.extend(RemoteCandidateRecord(**item) for item in local)
        return RemoteCandidateResponse(
            protocol=CANDIDATE_PROTOCOL_VERSION,
            groups=groups,
            records=records,
        )

    monkeypatch.setattr(RemoteRagGateway, "query_candidates", query_candidates)


@pytest.mark.asyncio
async def test_multi_library_rerank_reaches_tool_sources_and_latest_history(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    kb_a, docs_a = _setup_kb(
        test_db, test_user, name="kb-a", doc_names=("a-top", "a-second")
    )
    kb_b, docs_b = _setup_kb(test_db, test_user, name="kb-b", doc_names=("b-low",))
    a_top = _record(kb_a.id, docs_a[0].id, "a-top", score=0.99)
    a_second = _record(kb_a.id, docs_a[1].id, "a-second", score=0.98)
    b_low = _record(kb_b.id, docs_b[0].id, "b-low", score=0.1)
    candidates = {kb_a.id: [a_top, a_second], kb_b.id: [b_low]}
    ordinary = [{**a_top, "title": "a-top"}, {**a_second, "title": "a-second"}]

    async def query(self, spec, *, db=None):
        return {
            "mode": "rag_retrieval",
            "records": [dict(item) for item in ordinary],
            "total": len(ordinary),
            "total_estimated_tokens": sum(
                len(item["content"]) // 4 for item in ordinary
            ),
        }

    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))
    _patch_candidates(monkeypatch, candidates)
    monkeypatch.setattr(RemoteRagGateway, "query", query)
    subtask = _subtask(test_db, test_user)
    request = _request(test_user, subtask, [kb_a.id, kb_b.id])

    disabled = await _execute_internal_retrieve(
        request, test_db, read_user_id=test_user.id, task_id=None
    )
    assert [record.content for record in disabled.records] == ["a-top", "a-second"]
    assert all(record.rerank_rank is None for record in disabled.records)
    disabled_tool = KnowledgeBaseTool()
    disabled_output = json.loads(
        await disabled_tool._format_rag_result(
            disabled_tool._group_retrieved_records_by_kb(
                [record.model_dump(exclude_none=True) for record in disabled.records]
            ),
            "release checklist",
            2,
            redact_source_titles=False,
        )
    )
    assert [item["content"] for item in disabled_output["results"]] == [
        "a-top",
        "a-second",
    ]

    model_calls: list[list[str]] = []

    async def post(endpoint, body, deadline):
        documents = json.loads(body)["documents"]
        model_calls.append(documents)
        priority = {"b-low": 0, "a-top": 1, "a-second": 2}
        order = sorted(
            range(len(documents)), key=lambda index: priority[documents[index]]
        )
        return _model_payload(len(documents), order)

    _enable_policy(test_db, model)
    monkeypatch.setattr(rerank, "_post_model", post)
    response = await _execute_internal_retrieve(
        request, test_db, read_user_id=test_user.id, task_id=None
    )
    assert len(model_calls) == 1
    assert [record.content for record in response.records] == ["b-low", "a-top"]
    assert [record.rerank_rank for record in response.records] == [1, 2]
    assert [record.score for record in response.records] == [0.1, 0.99]
    assert [record.document_id for record in response.records] == [
        docs_b[0].id,
        docs_a[0].id,
    ]

    tool = KnowledgeBaseTool()
    output = json.loads(
        await tool._format_rag_result(
            tool._group_retrieved_records_by_kb(
                [record.model_dump(exclude_none=True) for record in response.records]
            ),
            "release checklist",
            2,
            redact_source_titles=False,
        )
    )
    assert [item["content"] for item in output["results"]] == ["b-low", "a-top"]
    assert [item["source_index"] for item in output["results"]] == [1, 2]
    assert [item["document_id"] for item in output["results"]] == [
        docs_b[0].id,
        docs_a[0].id,
    ]
    assert [
        (source["index"], source["title"], source["kb_id"])
        for source in output["sources"]
    ] == [(1, "b-low", kb_b.id), (2, "a-top", kb_a.id)]
    state = StreamingState(task_id=1, subtask_id=subtask.id, user_id=test_user.id)
    state.add_sources(_extract_sources("knowledge_base_search", json.dumps(output)))
    assert [source["title"] for source in state.sources] == ["b-low", "a-top"]
    assert [source["index"] for source in state.sources] == [1, 2]

    contexts = (
        test_db.query(SubtaskContext)
        .filter(SubtaskContext.subtask_id == subtask.id)
        .all()
    )
    by_kb = {context.type_data["knowledge_id"]: context for context in contexts}
    assert set(by_kb) == {kb_a.id, kb_b.id}
    for kb_id, expected_content in ((kb_b.id, "b-low"), (kb_a.id, "a-top")):
        payload = json.loads(by_kb[kb_id].extracted_text)
        assert [chunk["content"] for chunk in payload["chunks"]] == [expected_content]
        assert set(payload["chunks"][0]) == {
            "content",
            "source",
            "score",
            "knowledge_base_id",
            "source_index",
        }
        assert "rerank_rank" not in by_kb[kb_id].extracted_text


@pytest.mark.asyncio
async def test_model_timeout_keeps_fair_candidates_for_answer(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb_a, docs_a = _setup_kb(
        test_db, test_user, name="kb-a", doc_names=("a-top", "a-second")
    )
    kb_b, docs_b = _setup_kb(test_db, test_user, name="kb-b", doc_names=("b-low",))
    candidates = {
        kb_a.id: [
            _record(kb_a.id, docs_a[0].id, "a-top", score=0.99),
            _record(kb_a.id, docs_a[1].id, "a-second", score=0.98),
        ],
        kb_b.id: [_record(kb_b.id, docs_b[0].id, "b-low", score=0.1)],
    }
    subtask = _subtask(test_db, test_user)
    model_calls = 0

    async def post(endpoint, body, deadline):
        nonlocal model_calls
        model_calls += 1
        raise TimeoutError("model timeout")

    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))
    _patch_candidates(monkeypatch, candidates)
    monkeypatch.setattr(rerank, "_post_model", post)
    response = await _execute_internal_retrieve(
        _request(test_user, subtask, [kb_a.id, kb_b.id]),
        test_db,
        read_user_id=test_user.id,
        task_id=None,
    )
    assert model_calls == 1
    assert [record.content for record in response.records] == ["a-top", "b-low"]
    assert [record.score for record in response.records] == [0.99, 0.1]
    assert [record.rerank_rank for record in response.records] == [1, 2]


@pytest.mark.asyncio
async def test_full_concurrency_uses_fair_candidates_without_model_call(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb_a, docs_a = _setup_kb(
        test_db, test_user, name="kb-a", doc_names=("a-top", "a-second")
    )
    kb_b, docs_b = _setup_kb(test_db, test_user, name="kb-b", doc_names=("b-low",))
    candidates = {
        kb_a.id: [
            _record(kb_a.id, docs_a[0].id, "a-top", score=0.99),
            _record(kb_a.id, docs_a[1].id, "a-second", score=0.98),
        ],
        kb_b.id: [_record(kb_b.id, docs_b[0].id, "b-low", score=0.1)],
    }
    subtask = _subtask(test_db, test_user)
    model_calls = 0

    async def post(endpoint, body, deadline):
        nonlocal model_calls
        model_calls += 1
        return _model_payload(3)

    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(ranking, "SessionLocal", _session_factory(test_db))
    _patch_candidates(monkeypatch, candidates)
    monkeypatch.setattr(rerank, "_post_model", post)
    assert await rerank._acquire_slot(time.monotonic() + 5) is True
    try:
        response = await _execute_internal_retrieve(
            _request(test_user, subtask, [kb_a.id, kb_b.id]),
            test_db,
            read_user_id=test_user.id,
            task_id=None,
        )
    finally:
        rerank._release_slot()
    assert model_calls == 0
    assert [record.content for record in response.records] == ["a-top", "b-low"]
    assert [record.score for record in response.records] == [0.99, 0.1]
    assert [record.rerank_rank for record in response.records] == [1, 2]
