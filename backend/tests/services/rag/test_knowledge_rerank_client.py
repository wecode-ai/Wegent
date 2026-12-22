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


def test_encode_rerank_body_respects_actual_escaped_byte_budget() -> None:
    base = rerank.build_rerank_endpoint(_model_spec(), resource_id=1, fingerprint="f")
    endpoint = rerank.RerankEndpoint(
        url=base.url,
        model=base.model,
        headers=base.headers,
        capacity=3,
        timeout=1.0,
        max_request_bytes=240,
        max_response_bytes=1024,
        max_document_chars=100,
        resource_id=1,
        fingerprint="f",
    )
    docs = [
        {"content": '中文 "引号" \\ slash\n\t' + "内容" * 20},
        {"content": "😀 emoji " + "\u0001" * 3 + "更多"},
        {"content": "   visible after spaces" + "x" * 30},
    ]
    body, indexes = rerank.encode_rerank_body(endpoint, "问题", docs)
    assert len(body) <= endpoint.max_request_bytes
    payload = json.loads(body)
    assert payload["model"] == "rerank-v1"
    assert payload["query"] == "问题"
    assert payload["return_documents"] is False
    assert len(payload["documents"]) == len(indexes) >= 2
    assert all(text.strip() for text in payload["documents"])


@pytest.mark.parametrize(
    "payload,expected_count",
    [
        ({"results": [{"index": 0, "relevance_score": 1.0}]}, 2),
        (
            {
                "results": [
                    {"index": 0, "relevance_score": float("nan")},
                    {"index": 1, "relevance_score": 1.0},
                ]
            },
            2,
        ),
        (
            {
                "results": [
                    {"index": True, "relevance_score": 1.0},
                    {"index": 1, "relevance_score": 1.0},
                ]
            },
            2,
        ),
        (
            {
                "results": [
                    {"index": 0, "relevance_score": 1.0},
                    {"index": 0, "relevance_score": 2.0},
                ]
            },
            2,
        ),
    ],
)
def test_parse_permutation_rejects_invalid(payload, expected_count) -> None:
    with pytest.raises(rerank.RerankError):
        rerank.parse_rerank_permutation(payload, expected_count)


@pytest.mark.asyncio
async def test_model_protocol_no_redirect_and_pool_isolation(monkeypatch) -> None:
    model_pool = rerank.rerank_model_client()
    runtime_pool = rerank.rerank_runtime_client()
    assert model_pool is not runtime_pool
    await rerank.close_rerank_clients()

    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        payload = json.loads(request.content)
        return httpx.Response(
            200, json=_model_payload(len(payload["documents"]), [1, 0])
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(rerank, "rerank_model_client", lambda: client)
    endpoint = rerank.build_rerank_endpoint(
        _model_spec(), resource_id=1, fingerprint="f"
    )
    pool = [{"content": "first"}, {"content": "second"}]
    result = await rerank.order_with_model(
        endpoint, "question", pool, 2, asyncio.get_running_loop().time() + 2
    )
    assert result is not None and result[0]["content"] == "second"
    assert len(requests) == 1
    assert requests[0].method == "POST"
    assert str(requests[0].url) == "http://rerank.local/v1/rerank"
    assert "authorization" not in {key.lower() for key in requests[0].headers}
    await client.aclose()

    redirects: list[httpx.Request] = []

    def redirect_handler(request: httpx.Request) -> httpx.Response:
        redirects.append(request)
        return httpx.Response(
            302,
            headers={"Location": "http://evil.local/rerank"},
            json={"results": []},
        )

    redirect_client = httpx.AsyncClient(transport=httpx.MockTransport(redirect_handler))
    monkeypatch.setattr(rerank, "rerank_model_client", lambda: redirect_client)
    fallback = await rerank.order_with_model(
        endpoint, "question", pool, 2, asyncio.get_running_loop().time() + 2
    )
    assert fallback is None
    assert len(redirects) == 1
    await redirect_client.aclose()
    await rerank.close_rerank_clients()


class _SlowModelResponse:
    is_error = False
    is_redirect = False

    def __init__(self) -> None:
        self.reads = 0

    async def aiter_bytes(self, chunk_size: int = 8192):
        self.reads += 1
        await asyncio.sleep(0.4)
        yield b'{"results": []}'


class _SlowModelClient:
    def __init__(self) -> None:
        self.calls = 0
        self.timeouts: list[httpx.Timeout] = []
        self.response = _SlowModelResponse()

    def stream(self, method, url, *, content, headers, timeout):
        self.calls += 1
        self.timeouts.append(timeout)
        response = self.response

        class _Context:
            async def __aenter__(self):
                return response

            async def __aexit__(self, *args):
                return False

        return _Context()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("endpoint_timeout", "remaining", "model_shorter"),
    [(0.05, 0.4, True), (1.0, 0.05, False)],
)
async def test_model_timeout_uses_earlier_model_or_remaining_deadline(
    endpoint_timeout: float,
    remaining: float,
    model_shorter: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    base = rerank.build_rerank_endpoint(_model_spec(), resource_id=1, fingerprint="f")
    endpoint = rerank.RerankEndpoint(
        url=base.url,
        model=base.model,
        headers=base.headers,
        capacity=base.capacity,
        timeout=endpoint_timeout,
        max_request_bytes=base.max_request_bytes,
        max_response_bytes=base.max_response_bytes,
        max_document_chars=base.max_document_chars,
        resource_id=base.resource_id,
        fingerprint=base.fingerprint,
    )
    client = _SlowModelClient()
    monkeypatch.setattr(rerank, "rerank_model_client", lambda: client)
    started = asyncio.get_running_loop().time()
    result = await rerank.order_with_model(
        endpoint,
        "question",
        [{"content": "first"}, {"content": "second"}],
        2,
        started + remaining,
    )
    elapsed = asyncio.get_running_loop().time() - started
    assert result is None
    assert client.calls == 1
    captured = client.timeouts[0]
    if model_shorter:
        assert captured.read == pytest.approx(endpoint_timeout, abs=0.002)
    else:
        assert captured.read <= remaining
        assert captured.read < endpoint_timeout
    assert elapsed < 0.3


class _DelayedModelBody(httpx.AsyncByteStream):
    def __init__(self, delay: float, payload: bytes) -> None:
        self.delay = delay
        self.payload = payload

    async def __aiter__(self):
        await asyncio.sleep(self.delay)
        yield self.payload


def _timeout_model_endpoint(timeout: float) -> rerank.RerankEndpoint:
    base = rerank.build_rerank_endpoint(_model_spec(), resource_id=1, fingerprint="f")
    return rerank.RerankEndpoint(
        url=base.url,
        model=base.model,
        headers=base.headers,
        capacity=base.capacity,
        timeout=timeout,
        max_request_bytes=base.max_request_bytes,
        max_response_bytes=base.max_response_bytes,
        max_document_chars=base.max_document_chars,
        resource_id=base.resource_id,
        fingerprint=base.fingerprint,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("endpoint_timeout", "remaining"),
    [(0.2, 1.0), (0.2, 0.18)],
)
async def test_segmented_slow_model_response_respects_whole_request_timeout(
    endpoint_timeout: float,
    remaining: float,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_MAX_CONCURRENCY", 1)
    await rerank.close_rerank_clients()
    calls: list[dict[str, float]] = []
    payload = (
        b'{"results":[{"index":1,"relevance_score":1.0},'
        b'{"index":0,"relevance_score":0.0}]}'
    )

    async def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request.extensions["timeout"])
        await asyncio.sleep(0.14)
        return httpx.Response(200, stream=_DelayedModelBody(0.14, payload))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        monkeypatch.setattr(rerank, "rerank_model_client", lambda: client)
        started = asyncio.get_running_loop().time()
        result = await rerank.order_with_model(
            _timeout_model_endpoint(endpoint_timeout),
            "question",
            [{"content": "first"}, {"content": "second"}],
            2,
            started + remaining,
        )
    assert result is None
    assert len(calls) == 1
    assert not rerank._slot_semaphore().locked()
    await rerank.close_rerank_clients()


@pytest.mark.asyncio
async def test_fast_model_response_is_still_adopted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_MAX_CONCURRENCY", 1)
    await rerank.close_rerank_clients()
    calls = 0
    payload = {
        "results": [
            {"index": 1, "relevance_score": 1.0},
            {"index": 0, "relevance_score": 0.0},
        ]
    }

    async def handle(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json=payload)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        monkeypatch.setattr(rerank, "rerank_model_client", lambda: client)
        result = await rerank.order_with_model(
            _timeout_model_endpoint(0.2),
            "question",
            [{"content": "first"}, {"content": "second"}],
            2,
            asyncio.get_running_loop().time() + 1.0,
        )
    assert result is not None
    assert [item["content"] for item in result] == ["second", "first"]
    assert calls == 1
    assert not rerank._slot_semaphore().locked()
    await rerank.close_rerank_clients()


@pytest.mark.asyncio
async def test_shared_candidate_operation_local_order_and_overflow_refill() -> None:
    calls: list[dict[str, Any]] = []

    class Adapter:
        def __init__(self, records):
            self.records = records

        async def execute(self, **kwargs):
            calls.append(kwargs)
            return {"records": self.records, "total": len(self.records)}

    def raw(kb_id: int, doc_id: int, content: str, score: float, chunk: int):
        return {
            "content": content,
            "title": f"doc-{doc_id}",
            "score": score,
            "metadata": {
                "knowledge_id": str(kb_id),
                "doc_ref": f"doc_{doc_id}",
                "chunk_id": chunk,
            },
        }

    targets = [
        QueryTarget(
            adapter=Adapter([raw(1, 10, "a1", 0.9, 1), raw(1, 10, "a2", 0.8, 2)]),
            knowledge_id="1",
            retrieval_config={"top_k": 1, "score_threshold": 0.5},
        ),
        QueryTarget(
            adapter=Adapter([]),
            knowledge_id="2",
            retrieval_config={"top_k": 1, "score_threshold": 0.5},
        ),
        QueryTarget(
            adapter=Adapter([raw(3, 30, "c1", 0.7, 1), raw(3, 30, "c2", 0.6, 2)]),
            knowledge_id="3",
            retrieval_config={"top_k": 1, "score_threshold": 0.5},
        ),
    ]
    without_dedup = await query_candidates(
        targets,
        query="q",
        windows={"1": 1, "2": 1, "3": 1},
        max_results=2,
        deduplicate_by_document=False,
    )
    assert without_dedup["groups"] == [
        {"knowledge_base_id": 1, "count": 1, "total": 2},
        {"knowledge_base_id": 2, "count": 0, "total": 0},
        {"knowledge_base_id": 3, "count": 1, "total": 2},
    ]
    assert [item["content"] for item in without_dedup["records"]] == ["a1", "c1"]
    assert calls[0]["retrieval_config"] == {"top_k": 1, "score_threshold": 0.5}
    assert len(calls) == 3

    calls.clear()
    with_dedup = await query_candidates(
        targets,
        query="q",
        windows={"1": 1, "2": 1, "3": 1},
        max_results=2,
        deduplicate_by_document=True,
    )
    assert with_dedup["groups"] == [
        {"knowledge_base_id": 1, "count": 2, "total": 2},
        {"knowledge_base_id": 2, "count": 0, "total": 0},
        {"knowledge_base_id": 3, "count": 1, "total": 2},
    ]
    assert [item["content"] for item in with_dedup["records"]] == ["a1", "a2", "c1"]
    assert calls[0]["retrieval_config"] == {"top_k": 8, "score_threshold": 0.5}
    assert len(calls) == 3
    assert all(call["retrieval_config"]["score_threshold"] == 0.5 for call in calls)


@pytest.mark.asyncio
async def test_candidate_gateway_protocol_validation_and_budget(monkeypatch) -> None:
    from app.services.rag import remote_gateway

    gateway = remote_gateway.RemoteRagGateway(
        base_url="http://runtime.local", auth_token="internal"
    )
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="q",
        max_results=2,
        route_mode="rag_retrieval",
        user_id=42,
        authorized_resources=[
            RemoteAuthorizedRetrievalResources(
                operation="query",
                knowledge_base_id=1,
                index_owner_user_id=42,
                retriever=RemoteRetrievalResourceRef(
                    kind="Retriever", name="r", namespace="default"
                ),
                embedding_model=RemoteRetrievalResourceRef(
                    kind="Model", name="e", namespace="default"
                ),
            )
        ],
    )
    deadline = asyncio.get_running_loop().time() + 2

    class Budget:
        def __init__(self, limit=1024):
            self.remaining = limit

        def consume(self, size):
            self.remaining -= size
            return self.remaining >= 0

    response_payload = {
        "protocol": "candidate-v1",
        "groups": [{"knowledge_base_id": 1, "count": 1, "total": 1}],
        "records": [
            {
                "content": "alpha",
                "title": "doc",
                "score": 0.9,
                "knowledge_base_id": 1,
                "document_id": 10,
                "metadata": {"knowledge_id": "1", "doc_ref": "doc_10"},
            }
        ],
    }

    def make_client(payload, status=200):
        requests = []

        def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(status, json=payload)

        return requests, httpx.AsyncClient(transport=httpx.MockTransport(handler))

    from app.services.rag import rerank as rerank_module

    requests, client = make_client(response_payload)
    monkeypatch.setattr(rerank_module, "rerank_runtime_client", lambda: client)
    result = await gateway.query_candidates(
        spec, windows={"1": 4}, deadline=deadline, byte_budget=Budget()
    )
    assert result.protocol == "candidate-v1"
    assert result.records[0].document_id == 10
    body = json.loads(requests[0].content)
    assert body["protocol"] == "candidate-v1"
    assert body["windows"] == {"1": 4}
    assert requests[0].url.path == "/internal/rag/candidates"
    await client.aclose()

    _, bad_version = make_client({**response_payload, "protocol": "other"})
    monkeypatch.setattr(rerank_module, "rerank_runtime_client", lambda: bad_version)
    with pytest.raises(CandidateUnsupported):
        await gateway.query_candidates(
            spec, windows={"1": 4}, deadline=deadline, byte_budget=Budget()
        )
    await bad_version.aclose()

    missing_groups = {k: v for k, v in response_payload.items() if k != "groups"}
    _, incomplete = make_client(missing_groups)
    monkeypatch.setattr(rerank_module, "rerank_runtime_client", lambda: incomplete)
    with pytest.raises(CandidateUnsupported):
        await gateway.query_candidates(
            spec, windows={"1": 4}, deadline=deadline, byte_budget=Budget()
        )
    await incomplete.aclose()

    _, malformed = make_client(
        {
            **response_payload,
            "records": [{**response_payload["records"][0], "document_id": 0}],
        }
    )
    monkeypatch.setattr(rerank_module, "rerank_runtime_client", lambda: malformed)
    with pytest.raises(RemoteRagGatewayError) as malformed_error:
        await gateway.query_candidates(
            spec, windows={"1": 4}, deadline=deadline, byte_budget=Budget()
        )
    assert malformed_error.value.status_code == 502
    await malformed.aclose()

    _, oversized = make_client(response_payload)
    monkeypatch.setattr(rerank_module, "rerank_runtime_client", lambda: oversized)
    with pytest.raises(CandidateOverflow):
        await gateway.query_candidates(
            spec, windows={"1": 4}, deadline=deadline, byte_budget=Budget(limit=8)
        )
    await oversized.aclose()

    old_extra = {
        "detail": [
            {
                "type": "extra_forbidden",
                "loc": ["body", "protocol"],
                "msg": "Extra inputs are not permitted",
            }
        ]
    }
    _, old_client = make_client(old_extra, status=422)
    monkeypatch.setattr(rerank_module, "rerank_runtime_client", lambda: old_client)
    with pytest.raises(CandidateUnsupported):
        await gateway.query_candidates(
            spec, windows={"1": 4}, deadline=deadline, byte_budget=Budget()
        )
    await old_client.aclose()

    _, auth_client = make_client({"detail": "denied"}, status=403)
    monkeypatch.setattr(rerank_module, "rerank_runtime_client", lambda: auth_client)
    with pytest.raises(RemoteRagGatewayError) as auth_error:
        await gateway.query_candidates(
            spec, windows={"1": 4}, deadline=deadline, byte_budget=Budget()
        )
    assert auth_error.value.status_code == 403
    await auth_client.aclose()


@pytest.mark.asyncio
async def test_expired_deadline_raises_without_http_call(monkeypatch) -> None:
    from app.services.rag import remote_gateway

    gateway = remote_gateway.RemoteRagGateway(base_url="http://runtime.local")
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="q",
        max_results=2,
        route_mode="rag_retrieval",
        user_id=42,
        query_deadline=asyncio.get_running_loop().time() - 1,
    )
    with pytest.raises(RemoteRagGatewayError) as error:
        await gateway.query(spec)
    assert error.value.status_code == 504
    with pytest.raises(RemoteRagGatewayError) as candidate_error:
        await gateway.query_candidates(
            spec,
            windows={"1": 2},
            deadline=asyncio.get_running_loop().time() - 1,
            byte_budget=SimpleNamespace(consume=lambda _: True),
        )
    assert candidate_error.value.status_code == 504


@pytest.mark.asyncio
async def test_full_concurrency_falls_back_to_fair_candidates(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    gateway = FakeGateway(
        {
            kb.id: [
                _record(kb.id, docs[0].id, "alpha", score=0.9),
                _record(kb.id, docs[1].id, "beta", score=0.8),
            ]
        }
    )
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_MAX_CONCURRENCY", 1)
    await rerank.close_rerank_clients()
    loop_time = asyncio.get_running_loop().time()
    assert await rerank._acquire_slot(loop_time + 1) is True
    model_calls = 0

    async def post(endpoint, body, deadline):
        nonlocal model_calls
        model_calls += 1
        return _model_payload(2)

    monkeypatch.setattr(rerank, "_post_model", post)
    try:
        assert await rerank._acquire_slot(loop_time + 1) is False
        result = await ranking.try_rank(
            gateway,
            [_spec(kb, test_user.id)],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )
        assert result is not None
        assert model_calls == 0
        assert [item["content"] for item in result["records"]] == ["alpha", "beta"]
        assert [item["score"] for item in result["records"]] == [0.9, 0.8]
    finally:
        rerank._release_slot()
        await rerank.close_rerank_clients()


@pytest.mark.asyncio
async def test_rerank_connection_pools_are_isolated_and_closed() -> None:
    await rerank.close_rerank_clients()
    model_client = rerank.rerank_model_client()
    runtime_client = rerank.rerank_runtime_client()
    assert model_client is not runtime_client
    assert not model_client.is_closed
    assert not runtime_client.is_closed
    await rerank.close_rerank_clients()
    assert model_client.is_closed
    assert runtime_client.is_closed
