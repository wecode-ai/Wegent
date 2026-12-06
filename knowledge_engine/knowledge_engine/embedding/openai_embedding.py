# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""OpenAI embedding adapter that holds the shared dimension contract."""

from __future__ import annotations

from typing import List

from llama_index.embeddings.openai import OpenAIEmbedding
from pydantic import Field

from knowledge_engine.embedding.contract import ensure_vector_contract
from shared.event_reporting.operations import embedding_fact


class DimensionCheckedOpenAIEmbedding(OpenAIEmbedding):
    """OpenAI embedding that rejects vectors breaking the declared dimension."""

    sdk_retries_only: bool = Field(default=False, exclude=True)

    def _create_retry_decorator(self):
        if self.sdk_retries_only:
            # Let the SDK own the complete retry budget for each index batch.
            return lambda request: request
        return super()._create_retry_decorator()

    @embedding_fact("text")
    def _get_text_embedding(self, text: str) -> List[float]:
        return self._check_vector(super()._get_text_embedding(text))

    @embedding_fact("text")
    async def _aget_text_embedding(self, text: str) -> List[float]:
        return self._check_vector(await super()._aget_text_embedding(text))

    @embedding_fact("text_batch")
    def _get_text_embeddings(self, texts: List[str]) -> List[List[float]]:
        return self._check_vectors(super()._get_text_embeddings(texts))

    @embedding_fact("text_batch")
    async def _aget_text_embeddings(self, texts: List[str]) -> List[List[float]]:
        return self._check_vectors(await super()._aget_text_embeddings(texts))

    @embedding_fact("query")
    def _get_query_embedding(self, query: str) -> List[float]:
        return self._check_vector(super()._get_query_embedding(query))

    @embedding_fact("query")
    async def _aget_query_embedding(self, query: str) -> List[float]:
        return self._check_vector(await super()._aget_query_embedding(query))

    def _check_vectors(self, vectors: List[List[float]]) -> List[List[float]]:
        ensure_vector_contract(
            model=self.model_name,
            declared=self.dimensions,
            vectors=vectors,
        )
        return vectors

    def _check_vector(self, vector: List[float]) -> List[float]:
        return self._check_vectors([vector])[0]
