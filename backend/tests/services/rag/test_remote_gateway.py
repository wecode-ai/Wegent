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
@pytest.mark.parametrize("caller_user_id,request_user_id", [(None, 3), (84, 84)])
async def test_remote_gateway_index_document_posts_reference_mode_request(
    mocker,
    caller_user_id,
    request_user_id,
) -> None:
    db = MagicMock()
    mocker.patch(
        "app.services.rag.remote_gateway.build_content_ref_for_attachment",
        return_value=PresignedUrlContentRef(
            kind="presigned_url",
            url="https://storage.example.com/release-notes.md",
        ),
    )
    mocker.patch(
        "app.services.rag.remote_gateway._get_attachment_source_metadata",
        return_value=("release-notes.md", ".md"),
        create=True,
    )
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/index",
            status_code=202,
            json_body={"status": "accepted", "knowledge_id": "1"},
        ),
    )
    timeouts = []
    original_client = httpx.AsyncClient

    def record_client(*args, **kwargs):
        timeouts.append(httpx.Timeout(kwargs["timeout"]))
        return original_client(*args, **kwargs)

    mocker.patch("httpx.AsyncClient", side_effect=record_client)
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
        timeout=43.0,
    )
    spec = IndexRuntimeSpec(
        knowledge_base_id=1,
        document_id=2,
        index_owner_user_id=3,
        caller_user_id=caller_user_id,
        retriever_name="retriever-a",
        retriever_namespace="default",
        embedding_model_name="embedding-a",
        embedding_model_namespace="default",
        source=IndexSource(source_type="attachment", attachment_id=9),
    )

    result = await gateway.index_document(spec, db=db)

    assert timeouts[0].read == 5.0
    assert timeouts[0].connect == 2.0
    assert timeouts[0].write == 5.0
    assert timeouts[0].pool == 5.0
    assert result == {"status": "accepted"}
    post_mock.assert_awaited_once()
    args, kwargs = post_mock.await_args
    assert args[0] == "http://knowledge-runtime/internal/rag/index"
    assert kwargs["json"] == {
        "knowledge_base_id": 1,
        "user_id": request_user_id,
        "document_id": 2,
        "attempt": {"generation": 0, "trigger_summary": True, "trigger": "upload"},
        "source_file": "release-notes.md",
        "file_extension": ".md",
        "content_ref": {
            "kind": "presigned_url",
            "url": "https://storage.example.com/release-notes.md",
            "is_encrypted": False,
        },
    }


@pytest.mark.asyncio
async def test_remote_gateway_index_document_sends_authorized_resources(
    mocker,
) -> None:
    """Indexing sends the resources Backend authorized for the KB owner."""
    db = MagicMock()
    mocker.patch(
        "app.services.rag.remote_gateway.build_content_ref_for_attachment",
        return_value=PresignedUrlContentRef(
            kind="presigned_url",
            url="https://storage.example.com/release-notes.md",
        ),
    )
    mocker.patch(
        "app.services.rag.remote_gateway._get_attachment_source_metadata",
        return_value=("release-notes.md", ".md"),
        create=True,
    )
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/index",
            status_code=202,
            json_body={"status": "accepted", "knowledge_id": "1"},
        ),
    )
    gateway = RemoteRagGateway(base_url="http://knowledge-runtime")
    spec = IndexRuntimeSpec(
        knowledge_base_id=1,
        document_id=2,
        index_owner_user_id=3,
        retriever_name="retriever-a",
        retriever_namespace="default",
        embedding_model_name="embedding-a",
        embedding_model_namespace="default",
        authorized_resources=RemoteAuthorizedRetrievalResources(
            operation="index",
            knowledge_base_id=1,
            index_owner_user_id=3,
            retriever=RemoteRetrievalResourceRef(
                kind="Retriever", name="retriever-a", namespace="default"
            ),
            embedding_model=RemoteRetrievalResourceRef(
                kind="Model", name="embedding-a", namespace="default"
            ),
        ),
        source=IndexSource(source_type="attachment", attachment_id=9),
    )

    await gateway.index_document(spec, db=db)

    _, kwargs = post_mock.await_args
    assert kwargs["json"]["authorized_resources"] == {
        "operation": "index",
        "knowledge_base_id": 1,
        "index_owner_user_id": 3,
        "retriever": {
            "kind": "Retriever",
            "name": "retriever-a",
            "namespace": "default",
        },
        "embedding_model": {
            "kind": "Model",
            "name": "embedding-a",
            "namespace": "default",
        },
        "explicit_selection": False,
    }


@pytest.mark.asyncio
async def test_remote_gateway_index_document_closes_owned_session_before_http(
    mocker,
) -> None:
    db = MagicMock()
    db.closed = False

    def close_db() -> None:
        db.closed = True

    db.close.side_effect = close_db
    mocker.patch("app.services.rag.remote_gateway.SessionLocal", return_value=db)
    mocker.patch(
        "app.services.rag.remote_gateway.build_content_ref_for_attachment",
        return_value=PresignedUrlContentRef(
            kind="presigned_url",
            url="https://storage.example.com/release-notes.md",
        ),
    )
    mocker.patch(
        "app.services.rag.remote_gateway._get_attachment_source_metadata",
        return_value=("release-notes.md", ".md"),
        create=True,
    )

    async def post_after_session_closed(*args, **kwargs):
        assert db.closed is True
        return _build_response(
            url="http://knowledge-runtime/internal/rag/index",
            status_code=202,
            json_body={"status": "accepted", "knowledge_id": "1"},
        )

    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        side_effect=post_after_session_closed,
    )
    gateway = RemoteRagGateway(base_url="http://knowledge-runtime")
    spec = IndexRuntimeSpec(
        knowledge_base_id=1,
        document_id=2,
        index_owner_user_id=3,
        retriever_name="retriever-a",
        retriever_namespace="default",
        embedding_model_name="embedding-a",
        embedding_model_namespace="default",
        source=IndexSource(source_type="attachment", attachment_id=9),
    )

    result = await gateway.index_document(spec)

    assert result == {"status": "accepted"}
    db.rollback.assert_called_once()
    db.close.assert_called_once()
    post_mock.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("deduplicate", [None, False, True])
async def test_remote_gateway_query_posts_reference_mode_request(
    mocker, deduplicate: bool | None
) -> None:
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/query",
            status_code=200,
            json_body={
                "records": [
                    {
                        "content": "Release checklist",
                        "title": "Checklist",
                        "knowledge_base_id": 1,
                        "index_family": "chunk_vector",
                    }
                ],
                "total": 1,
                "total_estimated_tokens": 12,
            },
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="release checklist",
        search_hints={
            "semantic_query": "How to verify the release checklist?",
            "keywords": ["release", "checklist"],
            "phrases": ["release checklist"],
        },
        user_id=8,
        max_results=5,
        **({"deduplicate_by_document": deduplicate} if deduplicate is not None else {}),
        scope=RetrievalScope(document_ids=[10, 11]),
        metadata_condition={"key": "source", "operator": "==", "value": "kb"},
    )

    result = await gateway.query(spec)

    assert result == {
        "mode": "rag_retrieval",
        "records": [
            {
                "content": "Release checklist",
                "title": "Checklist",
                "score": None,
                "metadata": None,
                "knowledge_base_id": 1,
                "document_id": None,
                "index_family": "chunk_vector",
            }
        ],
        "total": 1,
        "total_estimated_tokens": 12,
    }
    args, kwargs = post_mock.await_args
    assert args[0] == "http://knowledge-runtime/internal/rag/query"
    expected_request = {
        "knowledge_base_ids": [1],
        "user_id": 8,
        "query": "release checklist",
        "search_hints": {
            "semantic_query": "How to verify the release checklist?",
            "keywords": ["release", "checklist"],
            "phrases": ["release checklist"],
        },
        "max_results": 5,
        "scope": {"document_ids": [10, 11]},
        "metadata_condition": {
            "key": "source",
            "operator": "==",
            "value": "kb",
        },
    }
    if deduplicate:
        expected_request["deduplicate_by_document"] = True
    assert kwargs["json"] == expected_request

    if not deduplicate:
        # The previous receiver has the same query fields except document mode,
        # and rejects unknown keys before attempting retrieval.
        previous_request = create_model(
            "PreviousRemoteQueryRequest",
            __base__=KnowledgeRuntimeProtocolModel,
            **{
                name: (field.annotation, field)
                for name, field in RemoteQueryRequest.model_fields.items()
                if name != "deduplicate_by_document"
            },
        )
        assert previous_request.model_validate(kwargs["json"]).query == spec.query
        assert (
            RemoteQueryRequest.model_validate(kwargs["json"]).deduplicate_by_document
            is False
        )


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
async def test_remote_gateway_query_posts_runtime_overrides(mocker) -> None:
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
        search_hints={
            "semantic_query": "How to verify the release checklist?",
            "keywords": ["release", "checklist"],
            "phrases": ["release checklist"],
        },
        user_id=8,
        max_results=5,
        knowledge_base_retrieval_overrides=[
            {
                "knowledge_base_id": 1,
                "retrieval_config": {
                    "top_k": 5,
                    "score_threshold": 0.2,
                    "retrieval_mode": "hybrid",
                    "vector_weight": 0.8,
                    "keyword_weight": 0.2,
                },
            }
        ],
    )

    await gateway.query(spec)

    _, kwargs = post_mock.await_args
    assert kwargs["json"]["search_hints"] == {
        "semantic_query": "How to verify the release checklist?",
        "keywords": ["release", "checklist"],
        "phrases": ["release checklist"],
    }
    assert kwargs["json"]["knowledge_base_retrieval_overrides"] == [
        {
            "knowledge_base_id": 1,
            "retrieval_config": {
                "top_k": 5,
                "score_threshold": 0.2,
                "retrieval_mode": "hybrid",
                "vector_weight": 0.8,
                "keyword_weight": 0.2,
            },
        }
    ]


@pytest.mark.asyncio
async def test_remote_gateway_query_posts_authorized_resource_references(
    mocker,
) -> None:
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/query",
            status_code=200,
            json_body={"records": [], "total": 0, "total_estimated_tokens": 0},
        ),
    )
    gateway = RemoteRagGateway(base_url="http://knowledge-runtime")
    spec = QueryRuntimeSpec(
        knowledge_base_ids=[1],
        query="release checklist",
        user_id=8,
        authorized_resources=[
            RemoteAuthorizedRetrievalResources(
                operation="query",
                knowledge_base_id=1,
                index_owner_user_id=8,
                retriever=RemoteRetrievalResourceRef(
                    kind="Retriever", name="retriever-a", namespace="default"
                ),
                embedding_model=RemoteRetrievalResourceRef(
                    kind="Model", name="embed-a", namespace="default"
                ),
            )
        ],
    )

    await gateway.query(spec)

    _, kwargs = post_mock.await_args
    assert kwargs["json"]["authorized_resources"] == [
        {
            "operation": "query",
            "knowledge_base_id": 1,
            "index_owner_user_id": 8,
            "retriever": {
                "kind": "Retriever",
                "name": "retriever-a",
                "namespace": "default",
            },
            "embedding_model": {
                "kind": "Model",
                "name": "embed-a",
                "namespace": "default",
            },
            "explicit_selection": False,
        }
    ]
    # The resolved execution configs are dropped by the runtime request.
    assert "knowledge_base_configs" not in kwargs["json"]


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


@pytest.mark.asyncio
async def test_remote_gateway_list_chunks_posts_reference_mode_request(mocker) -> None:
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/all-chunks",
            status_code=200,
            json_body={
                "chunks": [
                    {
                        "content": "Chunk A",
                        "title": "Doc A",
                        "chunk_id": 1,
                        "doc_ref": "doc-1",
                        "metadata": {"page": 1},
                    }
                ],
                "total": 1,
            },
        ),
    )
    gateway = RemoteRagGateway(
        base_url="http://knowledge-runtime",
    )
    spec = ListChunksRuntimeSpec(
        knowledge_base_id=1,
        index_owner_user_id=8,
        max_chunks=1000,
        query="list_index_chunks",
        metadata_condition={
            "operator": "and",
            "conditions": [
                {"key": "lang", "operator": "==", "value": "zh"},
            ],
        },
    )

    result = await gateway.list_chunks(spec)

    assert result == {
        "chunks": [
            {
                "content": "Chunk A",
                "title": "Doc A",
                "chunk_id": 1,
                "doc_ref": "doc-1",
                "metadata": {"page": 1},
            }
        ],
        "total": 1,
    }
    args, kwargs = post_mock.await_args
    assert args[0] == "http://knowledge-runtime/internal/rag/all-chunks"
    assert kwargs["json"] == {
        "knowledge_base_id": 1,
        "user_id": 8,
        "max_chunks": 1000,
        "query": "list_index_chunks",
        "metadata_condition": {
            "operator": "and",
            "conditions": [
                {"key": "lang", "operator": "==", "value": "zh"},
            ],
        },
    }


def test_gateway_factory_returns_the_remote_gateway() -> None:
    assert isinstance(get_rag_gateway(), RemoteRagGateway)


@pytest.mark.asyncio
async def test_remote_gateway_test_connection_posts_storage_config(mocker) -> None:
    post_mock = mocker.patch(
        "httpx.AsyncClient.post",
        return_value=_build_response(
            url="http://knowledge-runtime/internal/rag/test-connection",
            status_code=200,
            json_body={"success": True, "message": "Connection successful"},
        ),
    )
    timeouts = []
    original_client = httpx.AsyncClient

    def record_client(*args, **kwargs):
        timeouts.append(httpx.Timeout(kwargs["timeout"]))
        return original_client(*args, **kwargs)

    mocker.patch("httpx.AsyncClient", side_effect=record_client)
    gateway = RemoteRagGateway(base_url="http://knowledge-runtime", timeout=43.0)

    result = await gateway.test_connection(
        RemoteTestConnectionRequest(
            storage_type="qdrant",
            url="http://qdrant:6333",
            username="alice",
            password="secret",
            api_key="api-token",
        )
    )

    assert timeouts[0].read == 43.0
    assert timeouts[0].connect == 43.0
    assert result == {"success": True, "message": "Connection successful"}
    args, kwargs = post_mock.await_args
    assert args[0] == "http://knowledge-runtime/internal/rag/test-connection"
    assert kwargs["json"] == {
        "storage_type": "qdrant",
        "url": "http://qdrant:6333",
        "username": "alice",
        "password": "secret",
        "api_key": "api-token",
        "index_strategy": {"mode": "per_dataset"},
        "ext": {},
    }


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
