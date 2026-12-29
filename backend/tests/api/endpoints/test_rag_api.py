# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import ANY, AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

from app.services.rag.remote_gateway import RemoteRagGatewayError
from app.services.rag.runtime_specs import (
    DropKnowledgeIndexRuntimeSpec,
    PurgeKnowledgeRuntimeSpec,
    QueryRuntimeSpec,
)
from tests.utils.remote_only import reject_local_rag_imports  # noqa: F401


def _auth_header(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_public_rag_retrieve_uses_gateway_runtime_spec(
    test_client,
    test_token: str,
):
    payload = {
        "query": "release checklist",
        "search_hints": {
            "semantic_query": "How to verify the release checklist?",
            "keywords": ["release", "checklist"],
            "phrases": ["release checklist"],
        },
        "knowledge_id": "7",
        "retriever_ref": {
            "name": "retriever-a",
            "namespace": "default",
        },
        "embedding_model_ref": {
            "model_name": "embed-a",
            "model_namespace": "default",
        },
        "top_k": 6,
        "score_threshold": 0.45,
        "retrieval_mode": "hybrid",
        "hybrid_weights": {
            "vector_weight": 0.8,
            "keyword_weight": 0.2,
        },
        "metadata_condition": {
            "operator": "or",
            "conditions": [
                {"key": "source", "operator": "==", "value": "kb"},
                {"key": "lang", "operator": "==", "value": "zh"},
            ],
        },
    }
    runtime_spec = QueryRuntimeSpec(
        user_id=7,
        knowledge_base_ids=[7],
        query="release checklist",
        search_hints=payload["search_hints"],
        max_results=6,
        route_mode="rag_retrieval",
        metadata_condition=payload["metadata_condition"],
    )
    gateway = AsyncMock()
    gateway.query.return_value = {
        "mode": "rag_retrieval",
        "records": [
            {
                "content": "release checklist",
                "score": 0.91,
                "title": "Checklist",
                "metadata": {"source": "kb"},
            }
        ],
        "total": 1,
        "total_estimated_tokens": 0,
    }

    with (
        patch(
            "app.api.endpoints.rag.runtime_resolver.build_public_query_runtime_spec",
            return_value=runtime_spec,
        ) as mock_build_spec,
        patch(
            "app.api.endpoints.rag.get_rag_gateway",
            return_value=gateway,
        ) as mock_get_gateway,
    ):
        response = test_client.post(
            "/api/rag/retrieve",
            headers=_auth_header(test_token),
            json=payload,
        )

    assert response.status_code == 200
    assert response.json() == {
        "records": [
            {
                "content": "release checklist",
                "score": 0.91,
                "title": "Checklist",
                "metadata": {"source": "kb"},
            }
        ]
    }
    mock_build_spec.assert_called_once_with(
        db=ANY,
        knowledge_base_id=7,
        query="release checklist",
        search_hints=ANY,
        max_results=6,
        retriever_name="retriever-a",
        retriever_namespace="default",
        embedding_model_name="embed-a",
        embedding_model_namespace="default",
        user_id=ANY,
        user_name=ANY,
        score_threshold=0.45,
        retrieval_mode="hybrid",
        vector_weight=0.8,
        keyword_weight=0.2,
        metadata_condition=payload["metadata_condition"],
    )
    mock_get_gateway.assert_called_once()
    gateway.query.assert_awaited_once_with(runtime_spec, db=ANY)


def test_public_rag_chunks_rejects_pages_beyond_scan_limit(
    test_client,
    test_token: str,
):
    response = test_client.get(
        "/api/rag/chunks?knowledge_id=7&page=201&page_size=50",
        headers=_auth_header(test_token),
    )

    assert response.status_code == 400
    assert "chunk scan limit" in response.json()["detail"]


def test_public_rag_chunks_rejects_page_ranges_crossing_scan_limit(
    test_client,
    test_token: str,
):
    response = test_client.get(
        "/api/rag/chunks?knowledge_id=7&page=67&page_size=150",
        headers=_auth_header(test_token),
    )

    assert response.status_code == 400
    assert "chunk scan limit" in response.json()["detail"]


@pytest.mark.parametrize(
    ("method", "url", "patch_target", "builder", "gateway_method"),
    [
        (
            "get",
            "/api/rag/chunks?knowledge_id=7",
            "app.api.endpoints.rag.get_rag_gateway",
            "build_public_list_chunks_runtime_spec",
            "list_chunks",
        ),
        (
            "delete",
            "/api/rag/index-contents?knowledge_id=7",
            "app.api.endpoints.rag.get_rag_gateway",
            "build_public_purge_index_runtime_spec",
            "purge_knowledge_index",
        ),
        (
            "delete",
            "/api/rag/index?knowledge_id=7",
            "app.api.endpoints.rag.get_rag_gateway",
            "build_public_drop_index_runtime_spec",
            "drop_knowledge_index",
        ),
    ],
)
def test_public_rag_admin_entries_refuse_an_unauthorized_retriever(
    test_client,
    test_token: str,
    method: str,
    url: str,
    patch_target: str,
    builder: str,
    gateway_method: str,
):
    """A denied retriever stops the admin entries before any remote request."""

    gateway = AsyncMock()
    gateway_method_mock = AsyncMock()
    setattr(gateway, gateway_method, gateway_method_mock)

    with (
        patch(
            f"app.api.endpoints.rag.runtime_resolver.{builder}",
            side_effect=HTTPException(
                status_code=403, detail="Access denied to this group"
            ),
        ),
        patch(patch_target, return_value=gateway),
    ):
        response = getattr(test_client, method)(url, headers=_auth_header(test_token))

    assert response.status_code == 403
    assert response.json()["detail"] == "Access denied to this group"
    gateway_method_mock.assert_not_awaited()
