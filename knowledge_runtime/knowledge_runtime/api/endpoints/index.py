# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Index endpoint for document indexing operations."""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from shared.models import RemoteIndexRequest

router = APIRouter()


@router.post("/index", status_code=202)
async def index_document(
    request: RemoteIndexRequest,
    http_request: Request,
) -> JSONResponse:
    """Accept a document index attempt for background execution."""
    return http_request.app.state.index_jobs.submit(request)
