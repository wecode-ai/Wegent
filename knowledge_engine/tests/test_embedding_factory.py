# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import base64
import struct
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from openai import RateLimitError
from pytest_mock import MockerFixture

from knowledge_engine.embedding.contract import (
    ensure_vector_contract,
    resolve_declared_dimension,
)
from knowledge_engine.embedding.custom import CustomEmbedding
from knowledge_engine.embedding.errors import (
    EmbeddingDimensionMismatchError,
    EmbeddingResponseFormatError,
)
from knowledge_engine.embedding.factory import (
    create_embedding_model_from_runtime_config,
)
from shared.models import RuntimeEmbeddingModelConfig


@pytest.mark.parametrize("recovers", [True, False])
def test_index_embedding_retries_each_batch_at_most_twice(recovers: bool) -> None:
    calls = []

    def serve(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if recovers and len(calls) == 3:
            return httpx.Response(
                200, json={"data": [{"index": 0, "embedding": [0.1, 0.2]}]}
            )
        return httpx.Response(
            429,
            headers={"Retry-After": "0.001"},
            json={"error": {"message": "Try later"}},
        )

    embedding = create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="text-embedding-3-small",
            resolved_config={"protocol": "openai", "api_key": "test", "dimensions": 2},
        ),
        request_timeout=30.0,
    )
    with httpx.Client(transport=httpx.MockTransport(serve)) as client:
        embedding._http_client = client
        if recovers:
            assert embedding.get_text_embedding_batch(["text"]) == [[0.1, 0.2]]
        else:
            with pytest.raises(RateLimitError):
                embedding.get_text_embedding_batch(["text"])
    assert len(calls) == 3
    assert all(request.extensions["timeout"]["read"] == 30.0 for request in calls)


def test_create_embedding_model_uses_runtime_model_name_when_model_id_missing(
    mocker: MockerFixture,
) -> None:
    custom_embedding_cls = mocker.patch(
        "knowledge_engine.embedding.custom.CustomEmbedding",
        return_value=SimpleNamespace(),
    )

    create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="custom-embedding-model",
            resolved_config={
                "protocol": "openai",
                "base_url": "https://api.openai.com/v1",
                "custom_headers": {"X-Test": "1"},
                "encoding_format": "float",
            },
        )
    )

    custom_embedding_cls.assert_called_once_with(
        api_url="https://api.openai.com/v1/embeddings",
        model="custom-embedding-model",
        headers={"X-Test": "1"},
        api_key=None,
        dimensions=None,
        send_dimensions=True,
        encoding_format="float",
        supports_batch_input=True,
    )


def test_create_embedding_model_exposes_additional_input_modalities(
    mocker: MockerFixture,
) -> None:
    embedding_instance = SimpleNamespace()
    custom_embedding_cls = mocker.patch(
        "knowledge_engine.embedding.custom.CustomEmbedding",
        return_value=embedding_instance,
    )

    result = create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="custom-embedding-model",
            resolved_config={
                "protocol": "custom",
                "base_url": "https://example.com/embeddings",
                "additional_input_modalities": ["image"],
            },
        )
    )

    custom_embedding_cls.assert_called_once()
    assert result is embedding_instance
    assert result._additional_input_modalities == ["image"]


def test_create_embedding_model_passes_send_dimensions_to_custom_embedding(
    mocker: MockerFixture,
) -> None:
    custom_embedding_cls = mocker.patch(
        "knowledge_engine.embedding.custom.CustomEmbedding",
        return_value=SimpleNamespace(),
    )

    create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="qwen-embedding",
            resolved_config={
                "protocol": "openai",
                "base_url": "https://gateway.example.com/v1",
                "custom_headers": {"X-Test": "1"},
                "dimensions": 4096,
                "send_dimensions": False,
                "encoding_format": "float",
            },
        )
    )

    custom_embedding_cls.assert_called_once_with(
        api_url="https://gateway.example.com/v1/embeddings",
        model="qwen-embedding",
        headers={"X-Test": "1"},
        api_key=None,
        dimensions=4096,
        send_dimensions=False,
        encoding_format="float",
        supports_batch_input=True,
    )


def test_create_embedding_model_passes_send_dimensions_to_openai_embedding(
    mocker: MockerFixture,
) -> None:
    openai_embedding_cls = mocker.patch(
        "knowledge_engine.embedding.openai_embedding.DimensionCheckedOpenAIEmbedding",
        return_value=SimpleNamespace(),
    )

    create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="qwen-embedding",
            resolved_config={
                "protocol": "openai",
                "base_url": "https://gateway.example.com/v1",
                "dimensions": 4096,
                "send_dimensions": False,
            },
        )
    )

    openai_embedding_cls.assert_called_once_with(
        model="qwen-embedding",
        api_key=None,
        api_base="https://gateway.example.com/v1",
        dimensions=4096,
        send_dimensions=False,
    )


def test_create_embedding_model_sends_dimensions_by_default(
    mocker: MockerFixture,
) -> None:
    custom_embedding_cls = mocker.patch(
        "knowledge_engine.embedding.custom.CustomEmbedding",
        return_value=SimpleNamespace(),
    )

    create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="custom-embedding-model",
            resolved_config={
                "protocol": "custom",
                "base_url": "https://example.com/embeddings",
                "dimensions": 1024,
            },
        )
    )

    assert custom_embedding_cls.call_args.kwargs["send_dimensions"] is True


@pytest.mark.asyncio
async def test_custom_embedding_supports_async_text_embedding(
    mocker: MockerFixture,
) -> None:
    embedding = CustomEmbedding(
        api_url="https://api.openai.com/v1/embeddings",
        model="text-embedding-3-small",
    )
    mocker.patch.object(embedding, "_call_api", return_value=[0.1, 0.2, 0.3])

    result = await embedding._aget_text_embedding("release plan")

    assert result == [0.1, 0.2, 0.3]


def test_custom_embedding_sends_configured_output_format(
    mocker: MockerFixture,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {"data": [{"embedding": [0.1, 0.2, 0.3]}]}
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        dimensions=3,
        encoding_format="float",
    )

    result = embedding.get_text_embedding("release plan")

    assert result == [0.1, 0.2, 0.3]
    assert post.call_args.kwargs["json"] == {
        "model": "custom-embedding-model",
        "input": "release plan",
        "dimensions": 3,
        "encoding_format": "float",
    }


def test_custom_embedding_omits_unconfigured_output_format(
    mocker: MockerFixture,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {"data": [{"embedding": [0.1]}]}
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
    )

    embedding.get_text_embedding("release plan")
    embedding.get_text_embedding("incident review")

    assert [call.kwargs["json"] for call in post.call_args_list] == [
        {
            "model": "custom-embedding-model",
            "input": "release plan",
        },
        {
            "model": "custom-embedding-model",
            "input": "incident review",
        },
    ]


def test_custom_embedding_omits_dimensions_when_sending_is_disabled(
    mocker: MockerFixture,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {"data": [{"embedding": [0.1] * 1024}]}
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        dimensions=1024,
        send_dimensions=False,
    )

    result = embedding.get_text_embedding("release plan")

    assert len(result) == 1024
    assert post.call_args.kwargs["json"] == {
        "model": "custom-embedding-model",
        "input": "release plan",
    }
    assert resolve_declared_dimension(embedding) == 1024


def test_custom_embedding_keeps_the_vector_contract_when_sending_is_disabled(
    mocker: MockerFixture,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {"data": [{"embedding": [0.1] * 512}]}
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        dimensions=1024,
        send_dimensions=False,
    )

    with pytest.raises(EmbeddingDimensionMismatchError) as exc_info:
        embedding.get_text_embedding("release plan")

    assert exc_info.value.expected == 1024
    assert exc_info.value.actual == 512
    assert "dimensions" not in post.call_args.kwargs["json"]
    assert post.call_count == 1


@pytest.mark.parametrize("protocol", ["openai", "cohere", "jina", "custom"])
def test_embedding_factory_preserves_scalar_requests(
    mocker: MockerFixture, protocol: str
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {"data": [{"embedding": [1.0, 2.0]}]}
    embedding = create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="synthetic",
            resolved_config={
                "protocol": protocol,
                "base_url": "https://api.example.com/v1",
                "custom_headers": {"X-Test": "synthetic"},
            },
        )
    )

    assert embedding.get_query_embedding("north") == [1.0, 2.0]
    if protocol != "openai":
        assert embedding.get_text_embedding_batch(["north", "south"]) == [
            [1.0, 2.0],
            [1.0, 2.0],
        ]
        assert [call.kwargs["json"]["input"] for call in post.call_args_list] == [
            "north",
            "north",
            "south",
        ]
    else:
        assert post.call_args.kwargs["json"]["input"] == "north"


@pytest.mark.asyncio
@pytest.mark.parametrize("use_async", [False, True])
async def test_custom_embedding_batches_requests_and_aligns_returned_indices(
    mocker: MockerFixture, use_async: bool
) -> None:
    vectors = {"north": [1.0, 2.0], "south": [3.0, 4.0], "west": [5.0, 6.0]}

    def respond(*args, **kwargs):
        inputs = kwargs["json"]["input"]
        inputs = [inputs] if isinstance(inputs, str) else inputs
        response = mocker.Mock()
        response.json.return_value = {
            "data": [
                {"index": index, "embedding": vectors[text]}
                for index, text in reversed(list(enumerate(inputs)))
            ],
        }
        return response

    post = mocker.patch(
        "knowledge_engine.embedding.custom.requests.post", side_effect=respond
    )
    embedding = create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="synthetic",
            resolved_config={
                "protocol": "openai",
                "base_url": "https://api.example.com/v1",
                "custom_headers": {"X-Test": "synthetic"},
                "dimensions": 2,
            },
        )
    )
    embedding.embed_batch_size = 2

    result = (
        await embedding.aget_text_embedding_batch(list(vectors))
        if use_async
        else embedding.get_text_embedding_batch(list(vectors))
    )
    assert result == list(vectors.values())
    assert [call.kwargs["json"]["input"] for call in post.call_args_list] == [
        ["north", "south"],
        ["west"],
    ]
    assert all(
        call.kwargs["headers"]["X-Test"] == "synthetic" for call in post.call_args_list
    )


@pytest.mark.parametrize("indices", [[0], [0, 0], [0, 2], [0, True]])
def test_custom_embedding_rejects_unaligned_batch_without_retry(
    mocker: MockerFixture, indices: list[int]
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {
        "data": [{"index": index, "embedding": [1.0, 2.0]} for index in indices]
    }
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        dimensions=2,
        supports_batch_input=True,
    )

    with pytest.raises(EmbeddingResponseFormatError, match="embedding (count|index)"):
        embedding.get_text_embedding_batch(["north", "south"])

    assert post.call_count == 1


def test_custom_embedding_decodes_base64_float_response(
    mocker: MockerFixture,
) -> None:
    encoded = base64.b64encode(struct.pack("<3f", 0.1, 0.2, 0.3)).decode()
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {"data": [{"embedding": encoded}]}
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        dimensions=3,
        encoding_format="base64",
    )

    result = embedding.get_text_embedding("release plan")

    assert result == pytest.approx([0.1, 0.2, 0.3])


def test_custom_embedding_rejects_invalid_base64_in_batch_without_retry(
    mocker: MockerFixture,
) -> None:
    encoded = base64.b64encode(struct.pack("<2f", 1.0, 2.0)).decode()
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {
        "data": [
            {"index": 0, "embedding": encoded},
            {"index": 1, "embedding": "invalid!"},
        ]
    }
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="synthetic",
        dimensions=2,
        encoding_format="base64",
        supports_batch_input=True,
    )

    with pytest.raises(EmbeddingResponseFormatError, match="Invalid base64"):
        embedding.get_text_embedding_batch(["north", "south"])

    assert post.call_count == 1


@pytest.mark.parametrize("dimensions", [None, 2])
def test_custom_embedding_rejects_mixed_batch_dimensions_without_retry(
    mocker: MockerFixture, dimensions: int | None
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {
        "data": [
            {"index": 0, "embedding": [1.0, 2.0]},
            {"index": 1, "embedding": [3.0]},
        ]
    }
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="synthetic",
        dimensions=dimensions,
        supports_batch_input=True,
    )

    with pytest.raises(EmbeddingDimensionMismatchError) as error:
        embedding.get_text_embedding_batch(["north", "south"])

    assert (error.value.expected, error.value.actual) == (2, 1)
    assert post.call_count == 1


@pytest.mark.parametrize(
    ("response_embedding", "encoding_format", "expected_message"),
    [
        pytest.param(
            [0.1, 0.2, 0.3],
            "base64",
            "base64 string",
            id="base64-non-string",
        ),
        pytest.param(
            "not-valid-base64!",
            "base64",
            "Invalid base64",
            id="invalid-base64",
        ),
        pytest.param(
            "非 ASCII 响应",
            "base64",
            "Invalid base64",
            id="non-ascii-base64",
        ),
        pytest.param(
            "not-a-numeric-vector",
            "float",
            "numeric embedding array",
            id="float-string",
        ),
        pytest.param(
            "not-a-numeric-vector",
            None,
            "numeric embedding array",
            id="default-string",
        ),
        pytest.param(
            ["not-a-number"],
            None,
            "numeric embedding array",
            id="non-numeric-array",
        ),
    ],
)
def test_custom_embedding_rejects_invalid_provider_response_without_retry(
    mocker: MockerFixture,
    response_embedding: object,
    encoding_format: str | None,
    expected_message: str,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {"data": [{"embedding": response_embedding}]}
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        encoding_format=encoding_format,
    )

    with pytest.raises(EmbeddingResponseFormatError, match=expected_message):
        embedding.get_text_embedding("release plan")

    assert post.call_count == 1


@pytest.mark.parametrize(
    "response_payload",
    [
        pytest.param(ValueError("invalid JSON"), id="invalid-json"),
        pytest.param({}, id="missing-data"),
        pytest.param({"data": []}, id="empty-data"),
        pytest.param({"data": "invalid"}, id="invalid-data-type"),
        pytest.param({"data": [{}]}, id="missing-embedding"),
    ],
)
def test_custom_embedding_rejects_invalid_response_envelope_without_retry(
    mocker: MockerFixture,
    response_payload: object,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    if isinstance(response_payload, Exception):
        post.return_value.json.side_effect = response_payload
    else:
        post.return_value.json.return_value = response_payload
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
    )

    with pytest.raises(EmbeddingResponseFormatError, match="response envelope"):
        embedding.get_text_embedding("release plan")

    assert post.call_count == 1


def test_custom_embedding_rejects_unexpected_response_dimensions(
    mocker: MockerFixture,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {
        "data": [{"embedding": [0.1, 0.2, 0.3, 0.4]}]
    }
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        dimensions=3,
    )

    with pytest.raises(EmbeddingDimensionMismatchError) as exc_info:
        embedding.get_text_embedding("release plan")

    assert exc_info.value.model == "custom-embedding-model"
    assert exc_info.value.expected == 3
    assert exc_info.value.actual == 4
    assert post.call_count == 1


def test_custom_embedding_rejects_unexpected_query_dimensions(
    mocker: MockerFixture,
) -> None:
    post = mocker.patch("knowledge_engine.embedding.custom.requests.post")
    post.return_value.json.return_value = {
        "data": [{"embedding": [0.1, 0.2, 0.3, 0.4]}]
    }
    embedding = CustomEmbedding(
        api_url="https://api.example.com/v1/embeddings",
        model="custom-embedding-model",
        dimensions=3,
    )

    with pytest.raises(EmbeddingDimensionMismatchError) as exc_info:
        embedding.get_query_embedding("release plan")

    assert exc_info.value.expected == 3
    assert exc_info.value.actual == 4


def test_openai_embedding_rejects_undeclared_document_dimensions(
    mocker: MockerFixture,
) -> None:
    mocker.patch(
        "llama_index.embeddings.openai.base.get_embeddings",
        return_value=[[0.1, 0.2, 0.3, 0.4]],
    )
    embedding = create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="text-embedding-3-small",
            resolved_config={
                "protocol": "openai",
                "api_key": "sk-test",
                "dimensions": 3,
            },
        )
    )

    with pytest.raises(EmbeddingDimensionMismatchError) as exc_info:
        embedding.get_text_embedding_batch(["release plan"])

    assert exc_info.value.model == "text-embedding-3-small"
    assert exc_info.value.expected == 3
    assert exc_info.value.actual == 4


def test_openai_embedding_rejects_undeclared_query_dimensions(
    mocker: MockerFixture,
) -> None:
    mocker.patch(
        "llama_index.embeddings.openai.base.get_embedding",
        return_value=[0.1, 0.2, 0.3, 0.4],
    )
    embedding = create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="text-embedding-3-small",
            resolved_config={
                "protocol": "openai",
                "api_key": "sk-test",
                "dimensions": 3,
            },
        )
    )

    with pytest.raises(EmbeddingDimensionMismatchError) as exc_info:
        embedding.get_query_embedding("release plan")

    assert exc_info.value.expected == 3
    assert exc_info.value.actual == 4


def test_openai_embedding_keeps_the_declaration_without_sending_dimensions(
    mocker: MockerFixture,
) -> None:
    mocker.patch(
        "llama_index.embeddings.openai.base.get_embeddings",
        return_value=[[0.1, 0.2, 0.3]],
    )
    embedding = create_embedding_model_from_runtime_config(
        RuntimeEmbeddingModelConfig(
            model_name="text-embedding-3-small",
            resolved_config={
                "protocol": "openai",
                "api_key": "sk-test",
                "dimensions": 4,
                "send_dimensions": False,
            },
        )
    )

    assert embedding.dimensions is None
    assert resolve_declared_dimension(embedding) == 4

    with pytest.raises(EmbeddingDimensionMismatchError) as exc_info:
        embedding.get_text_embedding_batch(["release plan"])

    assert exc_info.value.expected == 4
    assert exc_info.value.actual == 3


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_vector_contract_rejects_non_finite_values_without_a_declaration(
    value: float,
) -> None:
    with pytest.raises(EmbeddingResponseFormatError, match="non-finite"):
        ensure_vector_contract(
            model="any-model",
            declared=None,
            vectors=[[0.1, value]],
        )


@pytest.mark.parametrize(
    "vector",
    [
        "0.1,0.2,0.3",
        [0.1, True, 0.3],
        [0.1, "0.2", 0.3],
    ],
)
def test_vector_contract_rejects_values_that_are_not_real_vectors(
    vector: object,
) -> None:
    with pytest.raises(EmbeddingResponseFormatError):
        ensure_vector_contract(
            model="any-model",
            declared=3,
            vectors=[vector],
        )


def test_vector_contract_accepts_an_all_zero_vector() -> None:
    ensure_vector_contract(
        model="any-model",
        declared=3,
        vectors=[[0.0, 0.0, 0.0]],
    )


def test_vector_contract_accepts_a_declared_legacy_vector() -> None:
    ensure_vector_contract(
        model="any-model",
        declared=3,
        vectors=[[0.1, 0.2, 0.3]],
    )
