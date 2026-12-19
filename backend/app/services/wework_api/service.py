# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Cancel a Responses turn over Runtime RPC."""

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.services import runtime_work_service as runtime
from app.services.wework_api import native
from app.services.wework_api.identity import ResponseIdentity
from app.services.wework_api.projection import TERMINAL
from shared.telemetry.decorators import trace_async


@trace_async("wework_api.cancel_response", "wework.api")
async def cancel_response(db: Session, user_id: int, identifier: str) -> dict:
    turn = await native.read_turn(db, user_id, ResponseIdentity.parse(identifier))
    snapshot = turn.response()
    if turn.status in TERMINAL:
        return snapshot
    if turn.runtime_turn_id is None and (
        not turn.is_latest or turn.conversation["running"]
    ):
        raise HTTPException(
            409, "Runtime did not provide a turn identity for targeted cancellation"
        )
    ack = await runtime.cancel_runtime_task(
        db=db,
        user_id=user_id,
        address=turn.conversation["_address"],
        runtime_turn_id=turn.runtime_turn_id,
    )
    if not ack.accepted:
        raise HTTPException(409, ack.error or "Runtime rejected cancellation")
    snapshot["cancellation_requested"] = True
    return snapshot
