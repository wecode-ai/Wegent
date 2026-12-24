# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from __future__ import annotations

from unittest.mock import MagicMock

import httpx
import pytest
from pydantic import create_model

from app.core.config import settings
from app.services.rag.gateway_factory import get_rag_gateway
from app.services.rag.remote_gateway import RemoteRagGateway, RemoteRagGatewayError
from app.services.rag.runtime_specs import (
    DeleteRuntimeSpec,
    DropKnowledgeIndexRuntimeSpec,
    IndexRuntimeSpec,
    IndexSource,
    ListChunksRuntimeSpec,
    PurgeKnowledgeRuntimeSpec,
    QueryRuntimeSpec,
)
from shared.models import (
    PresignedUrlContentRef,
    RemoteAuthorizedRetrievalResources,
    RemoteQueryRequest,
    RemoteRetrievalResourceRef,
    RemoteTestConnectionRequest,
    RetrievalScope,
    RuntimeEmbeddingModelConfig,
    RuntimeRetrievalConfig,
    RuntimeRetrieverConfig,
)
from shared.models.knowledge_runtime_protocol import KnowledgeRuntimeProtocolModel


def _build_response(
    *,
    url: str,
    status_code: int,
    json_body: dict,
) -> httpx.Response:
    request = httpx.Request("POST", url)
    return httpx.Response(status_code, json=json_body, request=request)


@pytest.mark.asyncio
async def test_index_submission_does_not_accept_a_redirect_with_a_json_body(mocker):
    mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/index",
            status_code=307,
            json_body={"status": "accepted"},
        ),
    )
    gateway = RemoteRagGateway(base_url="http://knowledge-runtime")
    payload = PresignedUrlContentRef(
        kind="presigned_url", url="https://example.invalid/doc.md"
    )

    with pytest.raises(RemoteRagGatewayError) as rejected:
        await gateway._post_model("/internal/rag/index", payload, submit_index=True)

    assert rejected.value.status_code == 307


@pytest.mark.asyncio
async def test_remote_gateway_query_posts_no_knowledge_base_configs(
    mocker,
) -> None:
    """A query is reference mode: the request body carries no execution config."""
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/query",
            status_code=200,
            json_body={
                "records": [],
                "total": 0,
                "total_estimated_tokens": 0,
            },
        ),
    )
    gateway = RemoteRagGateway(base_url="http://knowledge-runtime")
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="release checklist",
        user_id=8,
    )

    await gateway.query(spec)

    _, kwargs = post_mock.await_args
    assert "knowledge_base_configs" not in kwargs["json"]
    assert kwargs["json"]["knowledge_base_ids"] == [1]


@pytest.mark.asyncio
async def test_remote_gateway_translates_structured_remote_errors(mocker) -> None:
    mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/query",
            status_code=503,
            json_body={
                "code": "runtime_unavailable",
                "message": "knowledge runtime unavailable",
                "retryable": True,
            },
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )

    with pytest.raises(
        RemoteRagGatewayError, match="knowledge runtime unavailable"
    ) as exc:
        await gateway.query(
            QueryRuntimeSpec(
                knowledge_base_ids=[1],
                query="release",
                user_id=8,
            )
        )

    assert exc.value.code == "runtime_unavailable"
    assert exc.value.retryable is True
    assert exc.value.status_code == 503


@pytest.mark.asyncio
async def test_remote_gateway_wraps_transport_errors(mocker) -> None:
    mocker.patch(
        "httpx.AsyncClient.post",
        side_effect=httpx.ConnectError(
            "connection refused",
            request=httpx.Request(
                "POST", "http://knowledge-runtime/internal/rag/query"
            ),
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )

    with pytest.raises(RemoteRagGatewayError, match="transport error") as exc:
        await gateway.query(
            QueryRuntimeSpec(
                knowledge_base_ids=[1],
                query="release",
                user_id=8,
            )
        )

    assert exc.value.code == "remote_transport_error"
    assert exc.value.retryable is True
    assert exc.value.status_code is None


@pytest.mark.asyncio
async def test_remote_gateway_delete_posts_reference_mode_request(mocker) -> None:
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/delete-document-index",
            status_code=200,
            json_body={"status": "accepted", "knowledge_id": "1"},
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )
    spec = DeleteRuntimeSpec(
        knowledge_base_id=1,
        document_ref="9",
        index_owner_user_id=7,
    )

    result = await gateway.delete_document_index(spec, db=MagicMock())

    assert result == {"status": "accepted", "knowledge_id": "1"}
    args, kwargs = post_mock.await_args
    assert args[0] == "http://knowledge-runtime/internal/rag/delete-document-index"
    assert kwargs["json"] == {
        "knowledge_base_id": 1,
        "user_id": 7,
        "document_ref": "9",
    }


@pytest.mark.asyncio
async def test_remote_gateway_purge_index_posts_reference_mode_request(
    mocker,
) -> None:
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/purge-knowledge-index",
            status_code=200,
            json_body={"status": "deleted", "knowledge_id": "1", "deleted_chunks": 8},
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )
    spec = PurgeKnowledgeRuntimeSpec(
        knowledge_base_id=1,
        index_owner_user_id=7,
    )

    result = await gateway.purge_knowledge_index(spec, db=MagicMock())

    assert result == {"status": "deleted", "knowledge_id": "1", "deleted_chunks": 8}
    args, kwargs = post_mock.await_args
    assert args[0] == "http://knowledge-runtime/internal/rag/purge-knowledge-index"
    assert kwargs["json"] == {
        "knowledge_base_id": 1,
        "user_id": 7,
    }


@pytest.mark.asyncio
async def test_remote_gateway_drop_index_posts_reference_mode_request(mocker) -> None:
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/drop-knowledge-index",
            status_code=200,
            json_body={"status": "dropped", "knowledge_id": "1", "index_name": "kb_1"},
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )
    spec = DropKnowledgeIndexRuntimeSpec(
        knowledge_base_id=1,
        index_owner_user_id=7,
    )

    result = await gateway.drop_knowledge_index(spec, db=MagicMock())

    assert result == {"status": "dropped", "knowledge_id": "1", "index_name": "kb_1"}
    args, kwargs = post_mock.await_args
    assert args[0] == "http://knowledge-runtime/internal/rag/drop-knowledge-index"
    assert kwargs["json"] == {
        "knowledge_base_id": 1,
        "user_id": 7,
    }


def test_gateway_factory_returns_the_remote_gateway() -> None:
    assert isinstance(get_rag_gateway(), RemoteRagGateway)


# ============================================================================
# Authentication Tests
# ============================================================================


@pytest.mark.asyncio
async def test_gateway_adds_auth_header_when_token_configured(mocker) -> None:
    """Test that gateway adds Authorization header when auth_token is provided."""
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/query",
            status_code=200,
            json_body={"records": [], "total": 0, "total_estimated_tokens": 0},
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
        auth_token="test-auth-token-123",
    )
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="test",
        user_id=1,
    )

    await gateway.query(spec)

    args, kwargs = post_mock.await_args
    assert "headers" in kwargs
    assert kwargs["headers"]["Authorization"] == "Bearer test-auth-token-123"


@pytest.mark.asyncio
async def test_gateway_no_auth_header_when_token_empty(mocker, monkeypatch) -> None:
    """Test that gateway does not add Authorization header when token is empty."""
    # Ensure INTERNAL_SERVICE_TOKEN is empty so the test is deterministic
    monkeypatch.setattr(settings, "INTERNAL_SERVICE_TOKEN", "")

    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/query",
            status_code=200,
            json_body={"records": [], "total": 0, "total_estimated_tokens": 0},
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
        auth_token="",
    )
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="test",
        user_id=1,
    )

    await gateway.query(spec)

    args, kwargs = post_mock.await_args
    # When token is empty, headers should be empty dict
    assert kwargs.get("headers") == {}


@pytest.mark.asyncio
async def test_gateway_uses_settings_token_when_not_provided(
    mocker, monkeypatch
) -> None:
    """Test that gateway uses INTERNAL_SERVICE_TOKEN from settings when auth_token not provided."""
    monkeypatch.setattr(settings, "INTERNAL_SERVICE_TOKEN", "settings-token-456")

    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/query",
            status_code=200,
            json_body={"records": [], "total": 0, "total_estimated_tokens": 0},
        ),
    )
    # Create gateway without explicit auth_token
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="test",
        user_id=1,
    )

    await gateway.query(spec)

    args, kwargs = post_mock.await_args
    assert kwargs["headers"]["Authorization"] == "Bearer settings-token-456"
