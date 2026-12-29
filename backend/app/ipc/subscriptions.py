# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from pydantic import BaseModel, PositiveInt, StrictBool
from sqlalchemy.orm import Session

from app.ipc.client import post, socket_path
from app.ipc.session import has_pending_writes
from app.schemas.subscription import BackgroundExecutionStatus


class Claim(BaseModel):
    execution_id: PositiveInt | None


class Transition(BaseModel):
    changed: StrictBool


def claim(
    db: Session, subscription_id: int, expected: str, next_slot: str
) -> int | None:
    if has_pending_writes(db):
        raise RuntimeError("Claim requires a clean subscription snapshot")
    db.commit()
    return Claim.model_validate_json(
        post(
            socket_path(),
            "/uds/subscriptions/claim",
            dict(subscription_id=subscription_id, expected=expected, next=next_slot),
        )
    ).execution_id


def finish(
    db: Session,
    *,
    execution_id: int,
    status: BackgroundExecutionStatus,
    result_summary: str | None = None,
    error_message: str | None = None,
) -> bool:
    # Release lifecycle locks before the Rust writer updates the same plan.
    db.commit()
    return Transition.model_validate_json(
        post(
            socket_path(),
            "/uds/subscriptions/finish",
            dict(
                execution_id=execution_id,
                status=status.value,
                message=error_message or result_summary,
            ),
        )
    ).changed
