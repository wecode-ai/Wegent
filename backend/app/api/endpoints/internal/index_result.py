# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Receive results from a knowledge Runtime index attempt."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.services.auth.internal_service_token import verify_internal_service_token
from app.services.knowledge.index_result import process_runtime_index_result
from shared.models import RemoteIndexResult

router = APIRouter(
    prefix="/rag",
    tags=["internal-rag"],
    dependencies=[Depends(verify_internal_service_token)],
)


@router.post("/index-result")
async def receive_index_result(
    callback: RemoteIndexResult, db: Session = Depends(get_db)
) -> dict[str, Literal["applied", "duplicate"]]:
    outcome = await process_runtime_index_result(db, callback)
    if outcome == "missing":
        raise HTTPException(404, detail="index_document_missing")
    if outcome == "superseded":
        raise HTTPException(409, detail="index_attempt_superseded")
    return {"status": outcome}
