# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Query endpoint for RAG retrieval operations."""

from __future__ import annotations

from fastapi import APIRouter

from knowledge_runtime.services.query_executor import QueryExecutor
from shared.models import (
    RemoteCandidateQuery,
    RemoteCandidateResponse,
    RemoteQueryRequest,
    RemoteQueryResponse,
)

router = APIRouter()


@router.post("/query")
async def query_documents(
    request: RemoteQueryRequest,
) -> RemoteQueryResponse:
    """Query documents for RAG retrieval.

    Args:
        request: The query request containing query text and knowledge_base_ids.

    Returns:
        Query response with ranked records.
    """
    executor = QueryExecutor()
    return await executor.execute(request)


@router.post("/candidates")
async def query_candidates(
    request: RemoteCandidateQuery,
) -> RemoteCandidateResponse:
    """Return versioned per-library candidates in local order."""
    return await QueryExecutor().execute_candidates(request)
