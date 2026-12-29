# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Embedding model factory for resolved runtime config."""

from __future__ import annotations

from typing import Any

from knowledge_engine.embedding.capabilities import (
    normalize_additional_input_modalities,
)
from shared.knowledge_contracts import RuntimeEmbeddingModelConfig


def create_embedding_model_from_runtime_config(
    runtime_config: RuntimeEmbeddingModelConfig,
    *,
    request_timeout: float | None = None,
):
    resolved_config = runtime_config.resolved_config or {}
    return _create_embedding_model_from_resolved_values(
        protocol=resolved_config.get("protocol"),
        model_name=runtime_config.model_name,
        api_key=resolved_config.get("api_key"),
        base_url=resolved_config.get("base_url"),
        model_id=resolved_config.get("model_id"),
        custom_headers=resolved_config.get("custom_headers") or {},
        dimensions=resolved_config.get("dimensions"),
        send_dimensions=resolved_config.get("send_dimensions") is not False,
        encoding_format=resolved_config.get("encoding_format"),
        additional_input_modalities=resolved_config.get("additional_input_modalities"),
        request_timeout=request_timeout,
    )


def _create_embedding_model_from_resolved_values(
    *,
    protocol: str | None,
    model_name: str,
    api_key: str | None,
    base_url: str | None,
    model_id: str | None,
    custom_headers: dict[str, Any],
    dimensions: int | None,
    encoding_format: str | None,
    additional_input_modalities: list[str] | None,
    send_dimensions: bool = True,
    request_timeout: float | None = None,
):
    from knowledge_engine.embedding.custom import CustomEmbedding

    normalized_additional_input_modalities = normalize_additional_input_modalities(
        additional_input_modalities
    )
    if protocol == "openai":
        if custom_headers:
            api_url = (
                f"{base_url.rstrip('/')}/embeddings"
                if base_url
                else "https://api.openai.com/v1/embeddings"
            )
            return _attach_runtime_capabilities(
                CustomEmbedding(
                    api_url=api_url,
                    model=model_id or model_name or "text-embedding-3-small",
                    headers=custom_headers,
                    api_key=api_key,
                    dimensions=dimensions,
                    send_dimensions=send_dimensions,
                    encoding_format=encoding_format,
                    supports_batch_input=True,
                ),
                additional_input_modalities=normalized_additional_input_modalities,
            )

        from knowledge_engine.embedding.openai_embedding import (
            DimensionCheckedOpenAIEmbedding,
        )

        return _attach_runtime_capabilities(
            DimensionCheckedOpenAIEmbedding(
                model=model_id or model_name or "text-embedding-3-small",
                api_key=api_key,
                api_base=base_url,
                dimensions=dimensions,
                send_dimensions=send_dimensions,
                **(
                    {
                        "timeout": request_timeout,
                        "max_retries": 2,
                        "sdk_retries_only": True,
                    }
                    if request_timeout is not None
                    else {}
                ),
            ),
            additional_input_modalities=normalized_additional_input_modalities,
        )

    if protocol in {"cohere", "jina", "custom"}:
        if not base_url:
            raise ValueError(
                f"Embedding model '{model_name}' with protocol '{protocol}' "
                "requires base_url"
            )
        return _attach_runtime_capabilities(
            CustomEmbedding(
                api_url=base_url,
                model=model_id or model_name,
                headers=custom_headers if isinstance(custom_headers, dict) else {},
                api_key=api_key,
                dimensions=dimensions,
                send_dimensions=send_dimensions,
                encoding_format=encoding_format,
            ),
            additional_input_modalities=normalized_additional_input_modalities,
        )

    raise ValueError(
        f"Unsupported embedding protocol for model '{model_name}': {protocol}"
    )


def _attach_runtime_capabilities(
    embed_model,
    *,
    additional_input_modalities: list[str],
):
    """Expose resolved embedding capabilities on the runtime model instance."""
    object.__setattr__(
        embed_model,
        "_additional_input_modalities",
        list(additional_input_modalities),
    )
    return embed_model
