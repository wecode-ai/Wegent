# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Index endpoint for document indexing operations."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request

from knowledge_runtime.services.index_attempt import execute_index_attempt
from knowledge_runtime.services.index_executor import IndexExecutor
from shared.models import RemoteIndexRequest

router = APIRouter()


@router.post("/index")
async def index_document(
    request: RemoteIndexRequest,
    http_request: Request,
) -> dict[str, Any]:
    """Index a document for RAG retrieval.

    Args:
        request: The index request containing knowledge_base_id and content_ref.

    Returns:
        Indexing result with chunk_count, doc_ref, etc.
    """
    if request.attempt is not None:
        if request.document_id is None:
            raise HTTPException(400, detail="Index attempt requires a document_id")
        return await execute_index_attempt(
            request,
            document_id=request.document_id,
            attempt=request.attempt,
            redis=http_request.app.state.index_redis,
        )
    executor = IndexExecutor()
    return await executor.execute(request)
